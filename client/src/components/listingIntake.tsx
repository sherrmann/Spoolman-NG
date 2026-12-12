import { useTranslate } from "@refinedev/core";
import { Alert, Button, Input, Space } from "antd";
import { useEffect, useRef, useState } from "react";
import { extractListing, SpoolIntakeExtraction } from "../utils/queryAI";
import { parseBooleanSettingValue, useGetSettings } from "../utils/querySettings";

export function ListingIntake({ onPreview }: { onPreview: (fields: SpoolIntakeExtraction) => void }) {
  const t = useTranslate();
  const settings = useGetSettings();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  if (!parseBooleanSettingValue(settings.data?.ai_feature_scan_to_spool?.value)) return null;

  async function preview() {
    if (request.current || !text.trim()) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError("");
    try {
      const fields = await extractListing(text.trim(), controller.signal);
      if (!controller.signal.aborted) {
        onPreview(fields);
        setText("");
      }
    } catch (err) {
      if (!controller.signal.aborted)
        setError(
          err instanceof Error && err.message === "intake.listing_empty" ? err.message : "intake.listing_failed",
        );
    } finally {
      if (!controller.signal.aborted) setBusy(false);
      request.current = null;
    }
  }

  return (
    <details style={{ marginBottom: 16 }}>
      <summary>{t("intake.listing_title")}</summary>
      <Space direction="vertical" style={{ width: "100%" }}>
        <label htmlFor="listing-text">{t("intake.listing_hint")}</label>
        <Input.TextArea
          id="listing-text"
          aria-label={t("intake.listing_text")}
          value={text}
          rows={4}
          maxLength={8000}
          disabled={busy}
          onChange={(event) => setText(event.target.value)}
        />
        <Button loading={busy} disabled={!text.trim()} onClick={preview}>
          {t("intake.listing_preview")}
        </Button>
        {error && <Alert type="error" role="alert" message={t(error)} />}
      </Space>
    </details>
  );
}
