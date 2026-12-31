import { type CSSProperties, type ReactNode, useId } from "react";
import { describedBy, FormField, type FormFieldLayout } from "./form-layout.tsx";
import "./controls.css";

// Styled with Tailwind utilities (src/tokens/tailwind.css, docs/tailwind.md).

/**
 * The range input, a touch target tall, across the field. Its track and thumb are drawn in controls.css (engine
 * pseudo-elements); the filled part runs to `--kt-slider-fill`.
 */
const rangeClass =
	"kt-slider kt-focusable m-0 block h-control-xs w-full min-w-0 cursor-pointer disabled:cursor-default disabled:opacity-50";

/** A mark: a short tick under the track, where a stop worth knowing sits (a preset). */
const markClass = "kt-slider-mark absolute top-0 h-1.5 w-px -translate-x-1/2 bg-border-strong";

export interface SliderFieldProps {
	readonly label: ReactNode;
	readonly value: number;
	readonly min: number;
	readonly max: number;
	readonly step: number;
	/** Asked for the new value, already on a step and within min and max. */
	readonly onChange: (value: number) => void;
	/** The value in words, as shown beside the label and read by screen readers: "4 vCPU", "256 MB". */
	readonly format: (value: number) => string;
	/** Values worth marking under the track, a few, such as the shapes a host keeps ready. */
	readonly marks?: readonly number[];
	/** A mark's words, where its unit goes without saying beside the ends': "4". Default: `format`'s. */
	readonly formatMark?: (value: number) => string;
	readonly hint?: ReactNode;
	readonly error?: ReactNode;
	readonly layout?: FormFieldLayout;
	readonly disabled?: boolean;
	readonly id?: string;
	readonly className?: string;
}

/** What a track is labelled with, evenly spaced along it: its ends, and the marks between them. */
export const sliderStops = (min: number, max: number, marks: readonly number[] = []): readonly number[] => [
	min,
	...[...new Set(marks)].filter((mark) => mark > min && mark < max).sort((a, b) => a - b),
	...(max > min ? [max] : []),
];

/** `min` doubled again and again until `max`: the marks of a range whose values are thought of in doublings, as memory. */
export function doublings(min: number, max: number): readonly number[] {
	const marks: number[] = [];
	for (let mark = min * 2; min > 0 && mark < max; mark *= 2) marks.push(mark);
	return marks;
}

/**
 * Where `value` sits along a track with these `stops`, 0 to 100. The stops are evenly spaced and the values between two
 * of them evenly between, so shapes that double (1, 2, 4, 8 vCPU) aren't bunched at the left.
 */
export function sliderPercent(value: number, stops: readonly number[]): number {
	const parts = stops.length - 1;
	const next = stops.findIndex((stop) => stop >= value);
	if (parts < 1 || next === 0) return 0;
	if (next < 0) return 100;
	const [from = 0, to = 0] = [stops[next - 1], stops[next]];
	return ((next - 1 + (value - from) / (to - from)) / parts) * 100;
}

/** The value at `percent` along that track: `sliderPercent` the other way. */
export function sliderValue(percent: number, stops: readonly number[]): number {
	const at = (Math.min(100, Math.max(0, percent)) / 100) * (stops.length - 1);
	const from = stops[Math.floor(at)] ?? 0;
	return from + (at % 1) * ((stops[Math.ceil(at)] ?? from) - from);
}

/**
 * The value a key moves to, or undefined for one the slider doesn't take. A step is a value's, where the browser's own
 * would be the track's: a sixteenth of it may be less than a step here and several there.
 */
export function sliderKey(key: string, value: number, min: number, max: number, step: number): number | undefined {
	const page = Math.max(step, onStep(min + (max - min) / 10, min, max, step) - min);
	const to: Readonly<Record<string, number>> = {
		ArrowRight: value + step,
		ArrowUp: value + step,
		ArrowLeft: value - step,
		ArrowDown: value - step,
		PageUp: value + page,
		PageDown: value - page,
		Home: min,
		End: max,
	};
	const next = to[key];
	return next === undefined ? undefined : onStep(next, min, max, step);
}

/** `value` on the nearest step from `min`, within `min` and `max`. */
export function onStep(value: number, min: number, max: number, step: number): number {
	if (max <= min) return min;
	const stepped = min + Math.round((value - min) / step) * step;
	return Math.min(Math.max(stepped, min), min + Math.floor((max - min) / step) * step);
}

/**
 * A number chosen along a range, such as a sandbox's vCPUs or memory: the browser's range input, with arrow keys, Home,
 * End and Page Up and Down, and `format`'s words for a screen reader. The value shows beside the label; the range's ends
 * and each of `marks` are evenly spaced along the track, each with its value under it.
 */
export function SliderField({
	label,
	value,
	min,
	max,
	step,
	onChange,
	format,
	marks,
	formatMark = format,
	hint,
	error,
	layout,
	disabled = false,
	id: suppliedId,
	className,
}: SliderFieldProps) {
	const generatedId = useId();
	const id = suppliedId ?? generatedId;
	const shown = onStep(value, min, max, step);
	const stops = sliderStops(min, max, marks);
	const percent = sliderPercent(shown, stops);
	return (
		<FormField
			id={id}
			label={label}
			htmlFor={id}
			extra={
				<output
					htmlFor={id}
					className="kt-slider-value ml-auto text-sm font-medium text-fg tabular-nums"
					aria-hidden="true"
				>
					{format(shown)}
				</output>
			}
			{...{ hint, error, layout, className }}
		>
			<div className="kt-slider-frame flex min-w-0 flex-col gap-0.5">
				<input
					id={id}
					type="range"
					className={rangeClass}
					min={0}
					max={100}
					step="any"
					value={percent}
					disabled={disabled || max <= min}
					aria-valuetext={format(shown)}
					aria-invalid={error !== undefined || undefined}
					aria-describedby={describedBy(id, hint, error)}
					style={{ "--kt-slider-fill": `${percent}%` } as CSSProperties}
					onChange={(event) => onChange(onStep(sliderValue(Number(event.currentTarget.value), stops), min, max, step))}
					onKeyDown={(event) => {
						const next = sliderKey(event.key, shown, min, max, step);
						if (next === undefined || event.altKey || event.ctrlKey || event.metaKey) return;
						event.preventDefault();
						if (next !== shown) onChange(next);
					}}
				/>
				<div className="kt-slider-scale relative flex justify-between text-sm text-faint tabular-nums">
					{/* Inset by half a thumb, as the thumb's centre is at either end. */}
					<span aria-hidden="true" className="absolute inset-x-1 top-0">
						{stops.slice(1, -1).map((mark) => (
							<span key={mark} className="absolute top-0" style={{ left: `${sliderPercent(mark, stops)}%` }}>
								<span className={markClass} />
								<span className="absolute -translate-x-1/2 pt-1.5 whitespace-nowrap">{formatMark(mark)}</span>
							</span>
						))}
					</span>
					<span className="pt-1.5">{format(min)}</span>
					{max > min ? <span className="pt-1.5">{format(max)}</span> : null}
				</div>
			</div>
		</FormField>
	);
}
