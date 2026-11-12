import React from 'react';
import { AlertTriangle, RefreshCw, RotateCcw, Copy, Check, ChevronDown, ChevronUp } from 'lucide-react';
import safeStorage from '../utils/storage';

function sanitizeDiagnostics(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/ya29\.[a-zA-Z0-9_-]+/g, 'ya29.[REDACTED]')
    .replace(/AIza[a-zA-Z0-9_-]+/g, 'AIza[REDACTED]')
    .replace(/([?&](token|apiKey|key|pair|deviceToken|adminToken)=)[^&\s"']+/gi, '$1[REDACTED]')
    .replace(/("token"\s*:\s*")[^"]+"/gi, '$1[REDACTED]"')
    .replace(/("apiKey"\s*:\s*")[^"]+"/gi, '$1[REDACTED]"');
}

export default class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = {
      hasError: false,
      error: null,
      errorInfo: null,
      copied: false,
      showDiagnostics: false
    };
  }

  static getDerivedStateFromError(error) {
    return { hasError: true, error };
  }

  componentDidCatch(error, errorInfo) {
    console.error('ErrorBoundary caught an unhandled error:', error, errorInfo);
    this.setState({ errorInfo });
  }

  handleReload = () => {
    window.location.reload();
  };

  handleResetAndReload = () => {
    safeStorage.clearAllAppData();
    window.location.reload();
  };

  handleCopyDiagnostics = () => {
    const errorDetails = [
      `Error: ${this.state.error?.toString() || 'Unknown error'}`,
      `Stack: ${this.state.error?.stack || 'No stack trace'}`,
      `Component Stack: ${this.state.errorInfo?.componentStack || 'No component stack'}`,
      `URL: ${typeof window !== 'undefined' ? window.location.href : ''}`,
      `User Agent: ${typeof navigator !== 'undefined' ? navigator.userAgent : ''}`,
      `Timestamp: ${new Date().toISOString()}`
    ].join('\n\n');

    const sanitized = sanitizeDiagnostics(errorDetails);
    if (navigator?.clipboard?.writeText) {
      navigator.clipboard.writeText(sanitized).then(() => {
        this.setState({ copied: true });
        setTimeout(() => this.setState({ copied: false }), 2000);
      }).catch(() => {});
    }
  };

  render() {
    if (this.state.hasError) {
      if (typeof this.props.fallback === 'function') {
        return this.props.fallback({
          error: this.state.error,
          resetError: () => this.setState({ hasError: false, error: null, errorInfo: null })
        });
      }
      if (this.props.fallback) {
        return this.props.fallback;
      }

      const componentStack = this.state.errorInfo?.componentStack
        ? sanitizeDiagnostics(this.state.errorInfo.componentStack.trim())
        : null;

      return (
        <div className="min-h-screen bg-[#0a0a0a] text-neutral-100 flex items-center justify-center p-4">
          <div className="max-w-xl w-full bg-[#121212] border border-[#2a1616] rounded-2xl p-6 shadow-2xl text-center">
            <div className="w-14 h-14 rounded-2xl bg-[#200f0f] border border-[#3b1515] text-[#dc2626] flex items-center justify-center mx-auto mb-4">
              <AlertTriangle className="w-7 h-7 stroke-[1.8]" />
            </div>

            <h1 className="text-xl font-black tracking-tight text-white mb-2">
              Application Error
            </h1>

            <p className="text-xs text-neutral-400 mb-4 leading-relaxed">
              An unexpected interface error occurred. You can reload the application or reset your local state.
            </p>

            {this.state.error && (
              <div className="bg-[#080808] border border-[#222222] rounded-xl p-3 mb-4 text-left overflow-auto max-h-36">
                <p className="text-xs font-mono text-[#dc2626] font-semibold break-words">
                  {sanitizeDiagnostics(this.state.error.toString())}
                </p>
              </div>
            )}

            {/* Diagnostic Information Accordion */}
            {componentStack && (
              <div className="mb-4 text-left">
                <button
                  type="button"
                  onClick={() => this.setState(prev => ({ showDiagnostics: !prev.showDiagnostics }))}
                  className="w-full flex items-center justify-between px-3 py-2 text-xs font-medium text-neutral-400 bg-[#161616] border border-[#262626] rounded-xl hover:text-neutral-200 transition-colors"
                >
                  <span>Component Diagnostic Stack</span>
                  {this.state.showDiagnostics ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                </button>

                {this.state.showDiagnostics && (
                  <div className="mt-2 bg-[#09090b] border border-[#222222] rounded-xl p-3 overflow-auto max-h-48 text-[11px] font-mono text-neutral-400 whitespace-pre-wrap">
                    {componentStack}
                  </div>
                )}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-center gap-2.5">
              <button
                type="button"
                onClick={this.handleReload}
                className="flex-1 min-w-[120px] px-4 py-2.5 rounded-xl bg-[#dc2626] hover:bg-[#b91c1c] text-white text-xs font-bold flex items-center justify-center gap-2 transition-colors cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Reload Page</span>
              </button>

              <button
                type="button"
                onClick={this.handleResetAndReload}
                className="flex-1 min-w-[120px] px-4 py-2.5 rounded-xl bg-[#161616] hover:bg-[#1a1a1a] border border-[#282828] text-neutral-300 text-xs font-semibold flex items-center justify-center gap-2 transition-colors cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Reset & Reload</span>
              </button>

              <button
                type="button"
                onClick={this.handleCopyDiagnostics}
                className="px-3.5 py-2.5 rounded-xl bg-[#161616] hover:bg-[#1a1a1a] border border-[#282828] text-neutral-400 hover:text-neutral-200 text-xs font-medium flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                title="Copy sanitized error diagnostics"
              >
                {this.state.copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                <span>{this.state.copied ? 'Copied' : 'Copy'}</span>
              </button>
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
