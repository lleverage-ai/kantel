use std::collections::VecDeque;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::time::Duration;

use super::runs::{Job, pack_error, run_thread};
use super::{Kind, engine, try_engine};
use crate::config::DEFAULT_MEMORY_MIB;
use crate::limits::MIB;

/// Backoff for retrying a warm-pool refill after an OS thread-spawn failure (`pids.max`, `RLIMIT_NPROC`, memory
/// pressure). Only scheduled after a failure, so a healthy or idle host has no timer running.
const REFILL_RETRY_BASE: Duration = Duration::from_millis(500);
const REFILL_RETRY_MAX: Duration = Duration::from_secs(10);

// node/python warm pools ------------------------------------------------------------------------------------------

type Ready = std::sync::mpsc::Sender<Job>;

struct PoolState {
    ready: VecDeque<Ready>,
    /// Workers currently booting for `generation` (not yet in `ready`).
    booting: usize,
    /// Bumped by `renew` so workers started before `/reseed` discard themselves instead of entering the new pool.
    generation: u64,
}

/// A warm pool of pre-booted single-use isolate workers. `booting` and `ready` live under the same mutex, so refills
/// never double-count or miss a worker transitioning from booting to ready, and `ready_count` (when set, `PY_READY`)
/// stays in lockstep with `ready.len()`.
struct WarmPool {
    state: Mutex<PoolState>,
    ready_count: Option<&'static AtomicUsize>,
    retry_scheduled: AtomicBool,
    retry_failures: AtomicU32,
}

impl WarmPool {
    const fn new(ready_count: Option<&'static AtomicUsize>) -> WarmPool {
        WarmPool {
            state: Mutex::new(PoolState {
                ready: VecDeque::new(),
                booting: 0,
                generation: 0,
            }),
            ready_count,
            retry_scheduled: AtomicBool::new(false),
            retry_failures: AtomicU32::new(0),
        }
    }

    fn next_retry_delay(&self) -> Duration {
        let failures = self.retry_failures.fetch_add(1, Ordering::Relaxed);
        REFILL_RETRY_BASE
            .saturating_mul(1u32 << failures.min(5))
            .min(REFILL_RETRY_MAX)
    }

    fn reset_retry_backoff(&self) {
        self.retry_failures.store(0, Ordering::Relaxed);
    }

    fn schedule_retry(&'static self, refill: fn()) {
        let Some(eng) = try_engine() else {
            return;
        };
        let delay = self.next_retry_delay();
        self.schedule_retry_on(&eng.io, delay, refill);
    }

    fn schedule_retry_on(
        &'static self,
        io: &tokio::runtime::Handle,
        delay: Duration,
        refill: fn(),
    ) {
        if self
            .retry_scheduled
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        io.spawn(async move {
            tokio::time::sleep(delay).await;
            self.retry_scheduled.store(false, Ordering::Release);
            refill();
        });
    }

    fn sync_ready(&self, s: &PoolState) {
        if let Some(count) = self.ready_count {
            count.store(s.ready.len(), Ordering::Relaxed);
        }
    }

    /// Reserve up to `want - (ready + booting)` boot slots atomically under the pool mutex.
    fn reserve(&self, want: usize) -> Vec<BootTicket<'_>> {
        let mut s = self.state.lock().unwrap();
        let have = s.ready.len() + s.booting;
        let need = want.saturating_sub(have);
        s.booting += need;
        let generation = s.generation;
        (0..need)
            .map(|_| BootTicket {
                pool: self,
                generation,
                armed: true,
            })
            .collect()
    }

    /// Take one ready worker (if any) and reserve replacement boot slots to stay at `want`, in one lock.
    fn pop_and_reserve(&self, want: usize) -> (Option<Ready>, Vec<BootTicket<'_>>) {
        let mut s = self.state.lock().unwrap();
        let ready = s.ready.pop_front();
        self.sync_ready(&s);
        let have = s.ready.len() + s.booting;
        let need = want.saturating_sub(have);
        s.booting += need;
        let generation = s.generation;
        let tickets = (0..need)
            .map(|_| BootTicket {
                pool: self,
                generation,
                armed: true,
            })
            .collect();
        (ready, tickets)
    }

    /// Drop every ready worker, invalidate any worker still booting for the old generation, and reserve `want` fresh
    /// workers for the new generation.
    fn renew(&self, want: usize) -> Vec<BootTicket<'_>> {
        let (dropped, tickets) = {
            let mut s = self.state.lock().unwrap();
            s.generation += 1;
            let dropped = std::mem::take(&mut s.ready);
            s.booting = want;
            self.sync_ready(&s);
            let generation = s.generation;
            let tickets = (0..want)
                .map(|_| BootTicket {
                    pool: self,
                    generation,
                    armed: true,
                })
                .collect();
            (dropped, tickets)
        };
        drop(dropped);
        tickets
    }
}

/// Counts one booting warm-pool worker until it publishes into `ready` or exits/panics.
pub(super) struct BootTicket<'a> {
    pool: &'a WarmPool,
    generation: u64,
    armed: bool,
}

impl BootTicket<'_> {
    /// Atomically move this worker from `booting` into `ready` under the pool mutex. Returns false if the pool was
    /// renewed while this worker was booting (its isolate predates `/reseed` and must be discarded).
    pub(super) fn publish(mut self, tx: Ready) -> bool {
        let mut s = self.pool.state.lock().unwrap();
        self.armed = false;
        if s.generation != self.generation {
            return false;
        }
        s.booting = s.booting.saturating_sub(1);
        s.ready.push_back(tx);
        self.pool.sync_ready(&s);
        true
    }
}

impl Drop for BootTicket<'_> {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let mut s = self.pool.state.lock().unwrap_or_else(|e| e.into_inner());
        if s.generation == self.generation {
            s.booting = s.booting.saturating_sub(1);
        }
    }
}

// node/python thread spawning -------------------------------------------------------------------------------------

fn spawn_worker_thread(name: &str, f: Box<dyn FnOnce() + Send>) -> std::io::Result<()> {
    std::thread::Builder::new()
        .name(name.into())
        .stack_size(8 * MIB)
        .spawn(f)
        .map(|_| ())
}

fn thread_name(kind: Kind) -> &'static str {
    match kind {
        Kind::Node => "kt-node",
        _ => "kt-python",
    }
}

/// Spawn warm-pool worker threads for `tickets`. On an OS thread-spawn failure, logs the error, drops the failed and
/// remaining tickets (releasing their `booting` slots), and schedules a delayed retry rather than panicking.
fn spawn_warm_with<S>(
    kind: Kind,
    pool: &'static WarmPool,
    tickets: Vec<BootTicket<'static>>,
    refill: fn(),
    mut spawn: S,
) -> bool
where
    S: FnMut(&str, Box<dyn FnOnce() + Send>) -> std::io::Result<()>,
{
    if tickets.is_empty() {
        return true;
    }
    let name = thread_name(kind);
    for ticket in tickets {
        if let Err(e) = spawn(name, Box::new(move || run_thread(kind, None, Some(ticket)))) {
            tracing::warn!(
                error = %e,
                kind = kind.init_arg(),
                "failed to spawn warm pool worker; will retry refill later"
            );
            pool.schedule_retry(refill);
            return false;
        }
    }
    pool.reset_retry_backoff();
    true
}

fn dispatch_with<S>(
    kind: Kind,
    pool: &'static WarmPool,
    want: usize,
    mut job: Job,
    refill: fn(),
    mut spawn: S,
) where
    S: FnMut(&str, Box<dyn FnOnce() + Send>) -> std::io::Result<()>,
{
    if job.budget_mem == DEFAULT_MEMORY_MIB {
        loop {
            let (ready, tickets) = pool.pop_and_reserve(want);
            spawn_warm_with(kind, pool, tickets, refill, &mut spawn);
            match ready {
                Some(tx) => match tx.send(job) {
                    Ok(()) => return,
                    Err(e) => job = e.0,
                },
                None => break,
            }
        }
    }
    let (tx, rx) = std::sync::mpsc::channel();
    match spawn(
        thread_name(kind),
        Box::new(move || {
            if let Ok(job) = rx.recv() {
                run_thread(kind, Some(job), None);
            }
        }),
    ) {
        Ok(()) => {
            if let Err(e) = tx.send(job) {
                let _ = e.0.reply.send(pack_error(
                    1,
                    &format!(
                        "{}: worker thread exited before starting\n",
                        kind.init_arg()
                    ),
                ));
            }
        }
        Err(e) => {
            tracing::warn!(
                error = %e,
                kind = kind.init_arg(),
                "failed to spawn worker thread"
            );
            let _ = job.reply.send(pack_error(
                1,
                &format!("{}: could not start worker thread: {e}\n", kind.init_arg()),
            ));
        }
    }
}

// node pool -------------------------------------------------------------------------------------------------------

static NODE_POOL: WarmPool = WarmPool::new(None);

fn spawn_node_warm(tickets: Vec<BootTicket<'static>>) {
    spawn_warm_with(
        Kind::Node,
        &NODE_POOL,
        tickets,
        node_refill,
        spawn_worker_thread,
    );
}

pub fn node_refill() {
    spawn_node_warm(NODE_POOL.reserve(engine().cfg.node_pool));
}

/// Drops every ready node and python isolate and starts fresh ones (/reseed, after a VM restore): those in the pools
/// were made before the template snapshot, so every VM restored from it would give the same Math.random sequence in its
/// first runs. Dropping a pool entry's sender ends its waiting thread; any worker still booting from before the renew
/// sees its generation changed and exits instead of entering the pool.
pub fn renew_ready_pools() {
    let cfg = &engine().cfg;
    spawn_node_warm(NODE_POOL.renew(cfg.node_pool));
    spawn_python_warm(PY_POOL.renew(cfg.python_pool));
}

pub(super) fn node_dispatch(job: Job) {
    dispatch_with(
        Kind::Node,
        &NODE_POOL,
        engine().cfg.node_pool,
        job,
        node_refill,
        spawn_worker_thread,
    );
}

// python pool -----------------------------------------------------------------------------------------------------

static PY_POOL: WarmPool = WarmPool::new(Some(&PY_READY));
pub static PY_READY: AtomicUsize = AtomicUsize::new(0);

fn spawn_python_warm(tickets: Vec<BootTicket<'static>>) {
    spawn_warm_with(
        Kind::Python,
        &PY_POOL,
        tickets,
        python_refill,
        spawn_worker_thread,
    );
}

pub fn python_refill() {
    spawn_python_warm(PY_POOL.reserve(engine().cfg.python_pool));
}

pub(super) fn python_dispatch(job: Job) {
    dispatch_with(
        Kind::Python,
        &PY_POOL,
        engine().cfg.python_pool,
        job,
        python_refill,
        spawn_worker_thread,
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn warm_pool_never_over_spawns_and_keeps_ready_count_in_lockstep() {
        static READY: AtomicUsize = AtomicUsize::new(0);
        static POOL: WarmPool = WarmPool::new(Some(&READY));
        const WANT: usize = 3;

        // Many threads racing to refill at once reserve exactly WANT slots in total.
        let total_reserved = AtomicUsize::new(0);
        let tickets = Mutex::new(Vec::new());
        let barrier = std::sync::Barrier::new(8);
        std::thread::scope(|s| {
            for _ in 0..8 {
                s.spawn(|| {
                    barrier.wait();
                    let got = POOL.reserve(WANT);
                    total_reserved.fetch_add(got.len(), Ordering::SeqCst);
                    tickets.lock().unwrap().extend(got);
                });
            }
        });
        assert_eq!(total_reserved.load(Ordering::SeqCst), WANT);
        assert_eq!(READY.load(Ordering::Relaxed), 0);

        // Publishing workers while concurrent refills run never creates a dip where ready + booting < WANT.
        let mut rxs = Vec::new();
        for ticket in tickets.into_inner().unwrap() {
            let (tx, rx) = std::sync::mpsc::channel();
            assert!(ticket.publish(tx));
            rxs.push(rx);
            assert!(POOL.reserve(WANT).is_empty());
        }
        assert_eq!(READY.load(Ordering::Relaxed), WANT);

        // Failed boot (dropped ticket) releases its booting slot so the next refill replaces it.
        let (popped, repl) = POOL.pop_and_reserve(WANT);
        assert!(popped.is_some());
        assert_eq!(repl.len(), 1);
        assert_eq!(READY.load(Ordering::Relaxed), WANT - 1);
        drop(repl);
        let retry = POOL.reserve(WANT);
        assert_eq!(retry.len(), 1);
        let (tx, rx) = std::sync::mpsc::channel();
        assert!(retry.into_iter().next().unwrap().publish(tx));
        rxs.push(rx);
        assert_eq!(READY.load(Ordering::Relaxed), WANT);

        // Renew bumps generation, drops ready workers, zeroes READY, and discards stale booting workers.
        let (popped2, stale) = POOL.pop_and_reserve(WANT);
        assert!(popped2.is_some());
        assert_eq!(stale.len(), 1);
        let fresh = POOL.renew(WANT);
        assert_eq!(fresh.len(), WANT);
        assert_eq!(READY.load(Ordering::Relaxed), 0);

        // The worker that started before renew cannot enter the renewed pool or decrement its booting count.
        let (stale_tx, _stale_rx) = std::sync::mpsc::channel();
        assert!(!stale.into_iter().next().unwrap().publish(stale_tx));
        assert_eq!(READY.load(Ordering::Relaxed), 0);
        assert!(POOL.reserve(WANT).is_empty());

        // Fresh workers publish cleanly and bring READY back to WANT.
        let mut fresh_rxs = Vec::new();
        for ticket in fresh {
            let (tx, rx) = std::sync::mpsc::channel();
            assert!(ticket.publish(tx));
            fresh_rxs.push(rx);
        }
        assert_eq!(READY.load(Ordering::Relaxed), WANT);

        // Clean up static pool for repeatability.
        let _ = POOL.renew(0);
        assert_eq!(READY.load(Ordering::Relaxed), 0);
        drop(rxs);
        drop(fresh_rxs);
    }

    fn dummy_job(kind: Kind, budget_mem: usize) -> (Job, tokio::sync::oneshot::Receiver<Vec<u8>>) {
        let sem = std::sync::Arc::new(tokio::sync::Semaphore::new(1));
        let permit = sem.try_acquire_owned().unwrap();
        let (reply, rx) = tokio::sync::oneshot::channel();
        let job = Job {
            ctx_kind: kind,
            sandbox_id: std::sync::Arc::from("sbx"),
            command: crate::limits::Command::new(Duration::from_secs(10), Duration::from_secs(10)),
            budget_mem,
            run: super::super::RunState {
                index: std::collections::HashMap::new(),
                payload: std::sync::Arc::new(Vec::new()),
                stdin: Vec::new(),
                overlay: std::sync::Arc::default(),
                builtins: std::sync::Arc::default(),
                workspace: None,
            },
            meta: "{}".into(),
            control: std::sync::Arc::default(),
            reply,
            permit,
        };
        (job, rx)
    }

    fn unpack_meta(packed: &[u8]) -> serde_json::Value {
        let len = u32::from_be_bytes(packed[..4].try_into().unwrap()) as usize;
        serde_json::from_slice(&packed[4..4 + len]).unwrap()
    }

    #[test]
    fn thread_spawn_failure_fails_only_the_command_and_releases_pool_slots() {
        static READY: AtomicUsize = AtomicUsize::new(0);
        static POOL: WarmPool = WarmPool::new(Some(&READY));
        fn noop_refill() {}

        // 1. Pool refill spawn failure does not panic and releases booting slots so a later refill succeeds.
        let tickets = POOL.reserve(2);
        assert_eq!(tickets.len(), 2);
        let ok = spawn_warm_with(Kind::Python, &POOL, tickets, noop_refill, |_, _| {
            Err(std::io::Error::new(
                std::io::ErrorKind::WouldBlock,
                "Resource temporarily unavailable",
            ))
        });
        assert!(!ok);
        // Both slots were released back to 0 booting, so a retry reserves both again.
        let retry_tickets = POOL.reserve(2);
        assert_eq!(retry_tickets.len(), 2);
        let mut rxs = Vec::new();
        for t in retry_tickets {
            let (tx, rx) = std::sync::mpsc::channel();
            assert!(t.publish(tx));
            rxs.push(rx);
        }
        assert_eq!(READY.load(Ordering::Relaxed), 2);
        let _ = POOL.renew(0);
        drop(rxs);

        // 2. Dispatch spawn failure (both default-memory pool miss and non-default cold run) sends a packed error
        // with the OS reason instead of panicking.
        for (kind, mem) in [
            (Kind::Node, DEFAULT_MEMORY_MIB),
            (Kind::Node, 128),
            (Kind::Python, DEFAULT_MEMORY_MIB),
            (Kind::Python, 512),
        ] {
            let (job, mut rx) = dummy_job(kind, mem);
            dispatch_with(kind, &POOL, 1, job, noop_refill, |_, _| {
                Err(std::io::Error::new(
                    std::io::ErrorKind::WouldBlock,
                    "pids.max reached",
                ))
            });
            let packed = rx
                .try_recv()
                .expect("expected error reply from failed spawn");
            let meta = unpack_meta(&packed);
            assert_eq!(meta["exitCode"], 1, "{meta}");
            let stderr = meta["stderr"].as_str().unwrap_or("");
            assert!(
                stderr.contains("pids.max reached"),
                "expected OS reason in stderr, got: {stderr:?}"
            );
            // Pool booting slot from the failed refill attempt was also released.
            assert_eq!(POOL.reserve(1).len(), 1);
        }

        // 3. Dead pooled worker + failing replacement spawn returns the OS error cleanly without panicking.
        let t = POOL.reserve(1).into_iter().next().unwrap();
        let (dead_tx, dead_rx) = std::sync::mpsc::channel();
        drop(dead_rx);
        assert!(t.publish(dead_tx));
        let (job, mut rx) = dummy_job(Kind::Node, DEFAULT_MEMORY_MIB);
        dispatch_with(Kind::Node, &POOL, 1, job, noop_refill, |_, _| {
            Err(std::io::Error::new(
                std::io::ErrorKind::OutOfMemory,
                "cannot allocate thread stack",
            ))
        });
        let packed = rx.try_recv().expect("expected error reply");
        let meta = unpack_meta(&packed);
        assert_eq!(meta["exitCode"], 1, "{meta}");
        assert!(
            meta["stderr"]
                .as_str()
                .unwrap_or("")
                .contains("cannot allocate thread stack")
        );
        let _ = POOL.renew(0);
    }

    #[tokio::test]
    async fn scheduled_refill_retry_coalesces_and_fires_once() {
        static POOL: WarmPool = WarmPool::new(None);
        static CALLS: AtomicUsize = AtomicUsize::new(0);
        fn count_refill() {
            CALLS.fetch_add(1, Ordering::SeqCst);
        }

        let handle = tokio::runtime::Handle::current();
        POOL.schedule_retry_on(&handle, Duration::from_millis(20), count_refill);
        POOL.schedule_retry_on(&handle, Duration::from_millis(20), count_refill);
        POOL.schedule_retry_on(&handle, Duration::from_millis(20), count_refill);
        tokio::time::sleep(Duration::from_millis(60)).await;
        assert_eq!(CALLS.load(Ordering::SeqCst), 1);

        // After firing, another failure can schedule a subsequent retry.
        POOL.schedule_retry_on(&handle, Duration::from_millis(20), count_refill);
        tokio::time::sleep(Duration::from_millis(60)).await;
        assert_eq!(CALLS.load(Ordering::SeqCst), 2);
    }
}
