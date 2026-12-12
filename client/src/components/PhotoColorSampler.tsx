import { Button, Space } from "antd";
import { useTranslate } from "@refinedev/core";
import { useEffect, useRef, useState } from "react";
import "./photoColorSampler.css";

const ARROWS: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

const clamp = (value: number) => Math.max(0, Math.min(1, value));

export function PhotoColorSampler({ src, onSample }: { src: string; onSample: (color: string) => void }) {
  const t = useTranslate();
  const image = useRef<HTMLImageElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const target = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [broken, setBroken] = useState(false);
  const [selection, setSelection] = useState<{ x: number; y: number; color: string } | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    if (open && !broken) target.current?.focus();
  }, [open, broken]);

  function sample(x: number, y: number) {
    const photo = image.current;
    if (!photo?.naturalWidth || !photo.naturalHeight) return;
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    try {
      const context = canvas.getContext("2d");
      if (!context) throw new Error("Canvas unavailable");
      const pixelX = Math.min(photo.naturalWidth - 1, Math.floor(x * photo.naturalWidth));
      const pixelY = Math.min(photo.naturalHeight - 1, Math.floor(y * photo.naturalHeight));
      context.drawImage(photo, pixelX, pixelY, 1, 1, 0, 0, 1, 1);
      const [r, g, b, alpha] = context.getImageData(0, 0, 1, 1).data;
      if (!alpha) throw new Error("Transparent pixel");
      const color =
        "#" +
        [r, g, b]
          .map((channel) => channel.toString(16).padStart(2, "0"))
          .join("")
          .toUpperCase();
      setSelection({ x, y, color });
      setError(false);
    } catch {
      setSelection(null);
      setError(true);
    }
  }

  function close() {
    setOpen(false);
    setSelection(null);
    setError(false);
    opener.current?.focus();
  }

  return (
    <div className="photo-sampler">
      <div className="photo-sampler-frame">
        <img
          ref={image}
          src={src}
          alt={t("filament.fields.image")}
          onError={() => {
            setBroken(true);
            setSelection(null);
          }}
        />
        {open && !broken && (
          <button
            ref={target}
            type="button"
            className="photo-sampler-target"
            aria-label={t("filament.image.sample_target")}
            onClick={(event) => {
              if (event.detail === 0) {
                sample(selection?.x ?? 0.5, selection?.y ?? 0.5);
                return;
              }
              // The overlay has exactly the rendered image's dimensions, with no letterbox gutters.
              const rect = event.currentTarget.getBoundingClientRect();
              sample(clamp((event.clientX - rect.left) / rect.width), clamp((event.clientY - rect.top) / rect.height));
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                close();
              }
              const direction = ARROWS[event.key];
              if (!direction) return;
              event.preventDefault();
              const step = event.shiftKey ? 0.01 : 0.05;
              sample(
                clamp((selection?.x ?? 0.5) + direction[0] * step),
                clamp((selection?.y ?? 0.5) + direction[1] * step),
              );
            }}
          >
            {selection && (
              <span
                className="photo-sampler-marker"
                style={{ left: selection.x * 100 + "%", top: selection.y * 100 + "%" }}
                aria-hidden="true"
              />
            )}
          </button>
        )}
      </div>
      <Button ref={opener} aria-expanded={open} onClick={() => (open ? close() : setOpen(true))}>
        {t("filament.image.sample")}
      </Button>
      {open && (
        <Space direction="vertical">
          <span>{t("filament.image.sample_instructions")}</span>
          {(broken || error) && <span role="alert">{t("filament.image.sample_error")}</span>}
          <div className="photo-sampler-preview">
            {selection && (
              <span className="photo-sampler-swatch" style={{ backgroundColor: selection.color }} aria-hidden="true" />
            )}
            <output aria-live="polite">{selection?.color}</output>
          </div>
          <Space wrap>
            <Button onClick={close}>{t("buttons.cancel")}</Button>
            <Button
              type="primary"
              disabled={!selection}
              onClick={() => {
                if (!selection) return;
                onSample(selection.color);
                close();
              }}
            >
              {t("filament.image.sample_apply")}
            </Button>
          </Space>
        </Space>
      )}
    </div>
  );
}
