import { Component, type ReactNode } from "react";

interface Props {
	/** Where the children are (an address): going elsewhere clears a failure. Without it only `retry` does. */
	readonly at?: string;
	/** What shows in the children's place once drawing them has thrown; `retry` draws them afresh. */
	readonly fallback: (error: unknown, retry: () => void) => ReactNode;
	readonly children: ReactNode;
}

interface State {
	readonly failed?: { readonly error: unknown };
}

/**
 * Keeps an error thrown while drawing its children to its own place on screen. Not for a call that failed, nor code that
 * didn't load: `useLoad` and the console's page chunks say those.
 */
export class ErrorBoundary extends Component<Props, State> {
	override state: State = {};

	static getDerivedStateFromError(error: unknown): State {
		return { failed: { error } };
	}

	// Only a failure from before the move: what the new place throws as it is first drawn is its own.
	override componentDidUpdate(before: Props, { failed }: State): void {
		if (failed !== undefined && before.at !== this.props.at) this.setState({ failed: undefined });
	}

	private readonly retry = () => this.setState({ failed: undefined });

	override render(): ReactNode {
		const { failed } = this.state;
		return failed === undefined ? this.props.children : this.props.fallback(failed.error, this.retry);
	}
}
