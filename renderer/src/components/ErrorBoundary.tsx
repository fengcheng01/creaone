/**
 * 局部渲染隔离：单个区块或懒加载失败时不拖垮整个工作台。
 * 重试只重置本边界的错误状态并重新挂载子树，由子树重新从既有 store/后端读取任务、
 * 审批与草稿；不重启 Agent、不重放队列，也不清空已保存的草稿。
 */

import React from "react";

interface ErrorBoundaryProps {
  scope?: string;
  root?: boolean;
  children: React.ReactNode;
  onRetry?: () => void;
}

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error(`[CreaOne] ${this.props.scope ?? "界面"}渲染失败`, error, info);
  }

  private retry = () => {
    this.setState({ error: null });
    this.props.onRetry?.();
  };

  private reload = () => {
    window.location.reload();
  };

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    const scope = this.props.scope ?? "此区域";
    return (
      <div className={`error-boundary-fallback${this.props.root ? " is-root" : ""}`} role="alert">
        <p className="error-boundary-title"><strong>{scope}暂时无法显示。</strong></p>
        <p className="error-boundary-detail">{error.message || "发生未知错误"}</p>
        <div className="error-boundary-actions">
          <button type="button" className="btn btn-subtle" onClick={this.retry}>重试</button>
          {this.props.root && (
            <button type="button" className="btn btn-accent" onClick={this.reload}>重新加载界面</button>
          )}
        </div>
      </div>
    );
  }
}
