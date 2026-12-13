import { Component, type ErrorInfo, type ReactNode } from "react";

type Props = { children: ReactNode };
type State = { error: Error | null };

/**
 * Catches render-time errors inside the routed page so a bad response shape
 * or unexpected data degrades to an inline error card instead of unmounting
 * the whole React tree (which shows as a blank white page).
 */
export default class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[ui] page crashed:", error, info.componentStack);
  }

  render() {
    if (this.state.error) {
      return (
        <div className="card space-y-2">
          <h2 className="text-sm font-medium text-red-400">页面渲染出错</h2>
          <pre className="overflow-auto rounded bg-zinc-900 p-3 font-mono text-xs text-zinc-400">
            {this.state.error.message}
          </pre>
          <button className="btn-ghost w-fit" onClick={() => this.setState({ error: null })}>
            重试
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
