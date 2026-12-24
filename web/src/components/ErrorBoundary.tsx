import { Component, type ErrorInfo, type ReactNode } from "react";
import { reportClientError } from "../lib/clientError";
import { tr } from "../lib/i18n";
import "./ErrorBoundary.css";

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
  componentStack: string;
  copied: boolean;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = {
    error: null,
    componentStack: "",
    copied: false,
  };

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    const componentStack = (info.componentStack ?? "").trim();
    this.setState({ componentStack });
    reportClientError({
      kind: "react",
      message: error.message || error.name || "React render error",
      stack: error.stack,
      componentStack,
    });
  }

  private buildDiagnosticText(): string {
    const { error, componentStack } = this.state;
    const lines = [
      `Error: ${error?.message || error?.name || "Unknown error"}`,
      `URL: ${typeof window !== "undefined" ? window.location.href : ""}`,
      `Time: ${new Date().toISOString()}`,
    ];
    if (error?.stack) {
      lines.push("", "Stack:", error.stack);
    }
    if (componentStack) {
      lines.push("", "Component Stack:", componentStack);
    }
    return lines.join("\n");
  }

  private handleCopy = () => {
    const text = this.buildDiagnosticText();
    void navigator.clipboard?.writeText(text).then(() => {
      this.setState({ copied: true });
      window.setTimeout(() => {
        this.setState({ copied: false });
      }, 1500);
    });
  };

  private handleRetry = () => {
    this.setState({ error: null, componentStack: "", copied: false });
  };

  private handleReload = () => {
    window.location.reload();
  };

  render(): ReactNode {
    const { error, componentStack, copied } = this.state;
    if (!error) {
      return this.props.children;
    }

    const summary = error.message || error.name || tr("未知渲染异常", "Unknown rendering error");
    const diagnosticText = this.buildDiagnosticText();

    return (
      <div className="crash-shell" role="alert">
        <div className="crash-card">
          <h1 className="crash-title">{tr("界面遇到了一点意外", "Something went wrong")}</h1>
          <p className="crash-desc">
            {tr(
              "后台服务与正在进行的任务不受影响，错误栈已自动写入本地服务日志（server.log）。",
              "Background services and running tasks are unaffected. The stack trace has been written to the local server log (server.log).",
            )}
          </p>
          <div className="crash-summary">{summary}</div>
          <div className="crash-actions">
            <button type="button" className="btn primary" onClick={this.handleReload}>
              {tr("重新加载", "Reload")}
            </button>
            <button type="button" className="btn" onClick={this.handleRetry}>
              {tr("尝试恢复", "Try to recover")}
            </button>
            <button type="button" className="btn" onClick={this.handleCopy}>
              {copied ? tr("已复制错误栈", "Copied stack trace") : tr("复制错误详情", "Copy error details")}
            </button>
          </div>
          {(error.stack || componentStack) && (
            <details className="crash-details">
              <summary className="crash-details-toggle">{tr("查看错误栈", "View stack trace")}</summary>
              <pre className="crash-pre">{diagnosticText}</pre>
            </details>
          )}
        </div>
      </div>
    );
  }
}
