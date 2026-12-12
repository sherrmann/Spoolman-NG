import { useTranslate } from "@refinedev/core";
import { Alert, Button, ColorPicker, Form, Input, Modal, Space } from "antd";
import { useEffect, useRef, useState } from "react";
import { apiFetch } from "../../utils/authReloadHandler";
import { getAPIURL } from "../../utils/url";

interface SwatchResults {
  candidates: { id: number; manufacturer: string; name: string; material: string; color_hex: string; url: string }[];
  truncated: boolean;
}

interface FilamentColorPickerProps {
  vendors?: { value?: unknown; label?: React.ReactNode }[];
  newVendorName?: string;
  id?: string;
  value?: string;
  onChange?: (hex: string) => void;
  format?: "hex";
}

export function FilamentColorPicker({ vendors, newVendorName, id, value, onChange, format }: FilamentColorPickerProps) {
  const t = useTranslate();
  const form = Form.useFormInstance();
  const [open, setOpen] = useState(false);
  const [manufacturer, setManufacturer] = useState("");
  const [color, setColor] = useState("");
  const [results, setResults] = useState<SwatchResults>();
  const [loading, setLoading] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const pending = useRef<AbortController | null>(null);

  useEffect(() => () => pending.current?.abort(), []);

  function resetSearch() {
    pending.current?.abort();
    setResults(undefined);
    setLoading(false);
    setUnavailable(false);
  }

  function close() {
    resetSearch();
    setOpen(false);
  }

  async function search() {
    if (!manufacturer.trim() || !color.trim() || loading) return;
    resetSearch();
    const request = new AbortController();
    pending.current = request;
    setLoading(true);
    try {
      const query = new URLSearchParams({ manufacturer: manufacturer.trim(), color: color.trim() });
      const response = await apiFetch(`${getAPIURL()}/external/measured-swatches?${query}`, { signal: request.signal });
      if (!response.ok) throw new Error(String(response.status));
      const data: SwatchResults = await response.json();
      if (!request.signal.aborted) setResults(data);
    } catch {
      if (!request.signal.aborted) setUnavailable(true);
    } finally {
      if (!request.signal.aborted) setLoading(false);
    }
  }

  return (
    <>
      <Space id={id} wrap>
        <ColorPicker format={format} value={value} onChange={(color) => onChange?.(color.toHex())} />
        <Button
          htmlType="button"
          onClick={() => {
            const vendorId = form.getFieldValue("vendor_id");
            const selected = vendors?.find((option) => option.value === vendorId);
            const brand = vendorId == null ? newVendorName?.trim() : selected?.label;
            setManufacturer(typeof brand === "string" ? brand.slice(0, 100) : "");
            setColor((form.getFieldValue("name") ?? "").slice(0, 100));
            setOpen(true);
          }}
        >
          {t("filament.measured_swatches.lookup")}
        </Button>
      </Space>
      <Modal open={open} title={t("filament.measured_swatches.lookup")} footer={null} onCancel={close}>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            event.stopPropagation();
            void search();
          }}
        >
          <Space direction="vertical" style={{ width: "100%" }}>
            <label>
              {t("filament.fields.vendor")}
              <Input
                value={manufacturer}
                maxLength={100}
                onChange={(event) => {
                  resetSearch();
                  setManufacturer(event.target.value);
                }}
              />
            </label>
            <label>
              {t("filament.measured_swatches.color_name")}
              <Input
                value={color}
                maxLength={100}
                onChange={(event) => {
                  resetSearch();
                  setColor(event.target.value);
                }}
              />
            </label>
            <Button htmlType="submit" loading={loading} disabled={!manufacturer.trim() || !color.trim()}>
              {t("buttons.search")}
            </Button>
          </Space>
        </form>
        <p>
          {t("filament.measured_swatches.credit")} ·{" "}
          <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noreferrer">
            CC BY 4.0
          </a>
        </p>
        <div aria-live="polite">
          {unavailable && <Alert type="warning" showIcon message={t("filament.measured_swatches.unavailable")} />}
          {results?.candidates.length === 0 && <p>{t("filament.measured_swatches.empty")}</p>}
          {results?.truncated && <p>{t("filament.measured_swatches.truncated")}</p>}
        </div>
        {results && results.candidates.length > 0 && (
          <ul style={{ paddingInlineStart: 0, listStyle: "none" }}>
            {results.candidates.map((swatch) => (
              <li key={swatch.id} style={{ marginBlock: 12 }}>
                <Space wrap>
                  <span
                    aria-hidden="true"
                    style={{
                      display: "inline-block",
                      width: 24,
                      height: 24,
                      background: `#${swatch.color_hex}`,
                      border: "1px solid #888",
                    }}
                  />
                  <span>
                    {[swatch.manufacturer, swatch.name, swatch.material, `#${swatch.color_hex}`]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                  <a href={swatch.url} target="_blank" rel="noreferrer">
                    {t("filament.measured_swatches.source")} #{swatch.id}
                  </a>
                  <Button
                    htmlType="button"
                    onClick={() => {
                      const alpha = value?.length === 8 ? value.slice(6) : "";
                      onChange?.(swatch.color_hex + alpha);
                      close();
                    }}
                  >
                    {t("filament.measured_swatches.use")}
                  </Button>
                </Space>
              </li>
            ))}
          </ul>
        )}
      </Modal>
    </>
  );
}
