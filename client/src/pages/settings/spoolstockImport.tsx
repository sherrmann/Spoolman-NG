import { useTranslate } from "@refinedev/core";
import { Alert, Button, Space, Typography } from "antd";
import { useState } from "react";
import { importSpoolstock, type SpoolstockImportResult } from "../../utils/importExport";
import { useCurrentUser } from "../../utils/auth";

export function SpoolstockImport() {
  const t = useTranslate();
  const currentUser = useCurrentUser();
  const [file, setFile] = useState<File>();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SpoolstockImportResult>();
  const [requestError, setRequestError] = useState<string>();
  const errors = requestError ? [requestError] : (result?.errors ?? []);
  const canImport = result?.dry_run && errors.length === 0 && result.spools_created > 0;

  if (currentUser.data?.role !== "admin") return null;

  async function run(dryRun: boolean) {
    if (!file || busy || (!dryRun && !canImport)) return;
    setBusy(true);
    setResult(undefined);
    setRequestError(undefined);
    try {
      setResult(await importSpoolstock(file, dryRun));
    } catch (error) {
      setRequestError(String(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="spoolstock-import-title">
      <Typography.Title level={4} id="spoolstock-import-title">
        {t("settings.import_export.spoolstock.title")}
      </Typography.Title>
      <Typography.Paragraph type="secondary">{t("settings.import_export.spoolstock.help")}</Typography.Paragraph>
      <Space direction="vertical" style={{ width: "100%" }}>
        <label style={{ display: "grid", gap: 4 }}>
          <span>{t("settings.import_export.spoolstock.file")}</span>
          <input
            type="file"
            accept=".csv,text/csv"
            disabled={busy}
            style={{ maxWidth: "100%" }}
            onChange={(event) => {
              setFile(event.currentTarget.files?.[0]);
              setResult(undefined);
              setRequestError(undefined);
            }}
          />
        </label>
        <Space wrap>
          <Button disabled={!file || busy} onClick={() => void run(true)}>
            {t("settings.import_export.spoolstock.preview")}
          </Button>
          <Button type="primary" disabled={!canImport || busy} onClick={() => void run(false)}>
            {t("settings.import_export.spoolstock.commit")}
          </Button>
        </Space>
        <div aria-live="polite" aria-busy={busy}>
          {errors.length > 0 ? (
            <Alert
              type="error"
              message={t("settings.import_export.import_errors")}
              description={
                <ul>
                  {errors.map((error, index) => (
                    <li key={index}>{error}</li>
                  ))}
                </ul>
              }
            />
          ) : (
            result && (
              <Alert
                type={result.dry_run ? "info" : "success"}
                message={
                  <>
                    {result.dry_run && t("settings.import_export.dry_run_prefix") + " "}
                    {t("settings.import_export.spoolstock.counts", {
                      vendors: result.vendors_created,
                      newFilaments: result.filaments_created,
                      reusedFilaments: result.filaments_reused,
                      spools: result.spools_created,
                      skipped: result.spools_skipped,
                    })}
                  </>
                }
              />
            )
          )}
        </div>
      </Space>
    </section>
  );
}
