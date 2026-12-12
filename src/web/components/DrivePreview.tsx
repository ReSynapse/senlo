import { useSignal } from "@preact/signals";
import { useEffect, useRef } from "preact/hooks";
import { previewImageType } from "../../core/drive-preview.ts";
import { Loading } from "./Loading.tsx";

/**
 * Draws a raster image the bytes prove to be (never the declared type) onto a
 * canvas. Decoding through createImageBitmap needs no blob: or data: image
 * source, so the app's `img-src 'self'` policy stays as it is, and SVG or
 * HTML never render (docs/drive.md#security).
 */
export function DrivePreview({ name, bytes }: { name: string; bytes: Uint8Array }) {
  const canvas = useRef<HTMLCanvasElement>(null),
    state = useSignal<"loading" | "ready" | "unsupported">("loading");
  useEffect(() => {
    const type = previewImageType(bytes);
    if (!type) {
      state.value = "unsupported";
      return;
    }
    let cancelled = false;
    void createImageBitmap(new Blob([new Uint8Array(bytes)], { type }))
      .then((bitmap) => {
        const target = canvas.current;
        if (cancelled || !target) return bitmap.close();
        target.width = bitmap.width;
        target.height = bitmap.height;
        target.getContext("2d")?.drawImage(bitmap, 0, 0);
        bitmap.close();
        state.value = "ready";
      })
      .catch(() => {
        if (!cancelled) state.value = "unsupported";
      });
    return () => {
      cancelled = true;
    };
  }, [bytes, state]);
  return (
    <div class="flex flex-col gap-2">
      {state.value === "unsupported" && (
        <p class="text-sm text-muted">This file cannot be previewed. Download it instead.</p>
      )}
      {state.value === "loading" && <Loading label="Loading preview…" />}
      <canvas
        ref={canvas}
        role="img"
        aria-label={`Preview of ${name}`}
        hidden={state.value !== "ready"}
        class="h-auto max-h-[70vh] max-w-full self-start rounded-card border border-line object-contain"
      />
    </div>
  );
}
