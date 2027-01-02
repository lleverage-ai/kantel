use std::collections::VecDeque;
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};

use super::runs::{Job, run_thread};
use super::{Kind, engine};
use crate::config::DEFAULT_MEMORY_MIB;
use crate::limits::MIB;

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
        }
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

// node pool -------------------------------------------------------------------------------------------------------

static NODE_POOL: WarmPool = WarmPool::new(None);

fn spawn_node_warm(tickets: Vec<BootTicket<'static>>) {
    for ticket in tickets {
        std::thread::Builder::new()
            .name("kt-node".into())
            .stack_size(8 * MIB)
            .spawn(move || node_thread(None, Some(ticket)))
            .expect("node thread");
    }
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
    if job.budget_mem == DEFAULT_MEMORY_MIB {
        let (ready, tickets) = NODE_POOL.pop_and_reserve(engine().cfg.node_pool);
        spawn_node_warm(tickets);
        if let Some(tx) = ready {
            if let Err(e) = tx.send(job) {
                return node_dispatch(e.0);
            }
            return;
        }
    }
    std::thread::Builder::new()
        .name("kt-node".into())
        .stack_size(8 * MIB)
        .spawn(move || node_thread(Some(job), None))
        .expect("node thread");
}

fn node_thread(job: Option<Job>, ticket: Option<BootTicket<'static>>) {
    run_thread(Kind::Node, job, ticket);
}

// python pool -----------------------------------------------------------------------------------------------------

static PY_POOL: WarmPool = WarmPool::new(Some(&PY_READY));
pub static PY_READY: AtomicUsize = AtomicUsize::new(0);

fn spawn_python_warm(tickets: Vec<BootTicket<'static>>) {
    for ticket in tickets {
        std::thread::Builder::new()
            .name("kt-python".into())
            .stack_size(8 * MIB)
            .spawn(move || python_thread(None, Some(ticket)))
            .expect("python thread");
    }
}

pub fn python_refill() {
    spawn_python_warm(PY_POOL.reserve(engine().cfg.python_pool));
}

pub(super) fn python_dispatch(job: Job) {
    if job.budget_mem == DEFAULT_MEMORY_MIB {
        let (ready, tickets) = PY_POOL.pop_and_reserve(engine().cfg.python_pool);
        spawn_python_warm(tickets);
        if let Some(tx) = ready {
            if let Err(e) = tx.send(job) {
                return python_dispatch(e.0);
            }
            return;
        }
    }
    std::thread::Builder::new()
        .name("kt-python".into())
        .stack_size(8 * MIB)
        .spawn(move || python_thread(Some(job), None))
        .expect("python thread");
}

fn python_thread(job: Option<Job>, ticket: Option<BootTicket<'static>>) {
    run_thread(Kind::Python, job, ticket);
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
}
