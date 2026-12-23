import { AlertTriangle, CheckCircle2, Info, X, XCircle } from 'lucide-react';
import { useAppStore } from '../store/useAppStore';

export function Toasts() {
  const toasts = useAppStore((s) => s.toasts);
  const dismiss = useAppStore((s) => s.dismissToast);
  return (
    <div className="toasts" role="region" aria-live="polite" aria-label="Уведомления">
      {toasts.map((toast) => {
        const Icon = toast.kind === 'success' ? CheckCircle2 : toast.kind === 'warn' ? AlertTriangle : toast.kind === 'error' ? XCircle : Info;
        return (
          <div key={toast.id} className={`toast toast-${toast.kind}`} role="status">
            <Icon size={17} className="toast-icon" />
            <span className="toast-text">{toast.message}</span>
            <button type="button" className="toast-close" onClick={() => dismiss(toast.id)} aria-label="Закрыть уведомление">
              <X size={14} />
            </button>
          </div>
        );
      })}
    </div>
  );
}
