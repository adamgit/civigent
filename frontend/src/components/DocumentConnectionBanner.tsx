import type { CrdtBannerInfo } from "../services/crdt-connection-ux";

interface DocumentConnectionBannerProps {
  banner: CrdtBannerInfo | null;
  onReconnect: () => void;
}

const TONE_CLASS: Record<CrdtBannerInfo["tone"], string> = {
  red: "bg-red-50 border-red-200 text-red-800",
  amber: "bg-amber-50 border-amber-200 text-amber-800",
  green: "bg-green-50 border-green-200 text-green-800",
};

export function DocumentConnectionBanner({ banner, onReconnect }: DocumentConnectionBannerProps) {
  if (!banner) return null;

  return (
    <div
      className="pointer-events-none absolute inset-x-0 top-full z-40"
      role="status"
      aria-live="polite"
    >
      <div className={`flex items-center gap-3 border-b px-4 py-1.5 text-xs font-medium shadow-sm ${TONE_CLASS[banner.tone]}`}>
        <span>{banner.message}</span>
        {banner.offersReconnect ? (
          <button
            type="button"
            className="pointer-events-auto rounded border border-red-300 bg-white px-2 py-0.5 text-xs font-semibold text-red-800 hover:bg-red-100"
            onClick={onReconnect}
          >
            Reconnect now
          </button>
        ) : null}
      </div>
    </div>
  );
}
