import { useTranslate } from "@refinedev/core";
import { useQuery } from "@tanstack/react-query";
import { Button, Modal } from "antd";
import { useLayoutEffect, useRef, useState } from "react";
import { apiFetch } from "../../utils/authReloadHandler";

import { parseBooleanSettingValue, useGetSetting } from "../../utils/querySettings";
import { getAPIURL } from "../../utils/url";
import { filamentDisplayName } from "./functions";
import type { IFilament } from "./model";

interface PurchaseOption {
  store: string;
  url: string;
  ships_to: string[];
}

function readRegions(value?: string): string[] | undefined {
  if (!value) return undefined;
  try {
    const regions: unknown = JSON.parse(value);
    if (Array.isArray(regions) && regions.every((region) => typeof region === "string")) return regions;
  } catch {
    // Older servers may not expose this setting.
  }
}

function PurchaseOptionsDialog({ filament, onClose }: { filament: IFilament; onClose: () => void }) {
  const t = useTranslate();
  const refresh = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    refresh.current?.focus({ preventScroll: true });
  }, []);
  const setting = useQuery({
    queryKey: ["settings", "purchase_regions"],
    queryFn: async ({ signal }) => {
      const response = await apiFetch(`${getAPIURL()}/setting/purchase_regions`, { signal });
      if (!response.ok) throw new Error(String(response.status));
      return response.json() as Promise<{ value: string }>;
    },
    refetchOnMount: "always",
    networkMode: "always",
    retry: false,
  });
  const regions = setting.isError ? undefined : readRegions(setting.data?.value);
  const lookup = useQuery<PurchaseOption[]>({
    queryKey: ["filament", filament.id, "purchase-options"],
    queryFn: async ({ signal }) => {
      const response = await apiFetch(`${getAPIURL()}/filament/${filament.id}/purchase-options`, { signal });
      if (!response.ok) throw new Error(String(response.status));
      return response.json();
    },
    networkMode: "always",
    retry: false,
  });

  return (
    <Modal
      open
      title={t("purchase_options.title", {
        filament: filamentDisplayName(filament),
        interpolation: { escapeValue: false },
      })}
      footer={
        <Button
          ref={refresh}
          onClick={() => {
            void lookup.refetch({ cancelRefetch: false });
            void setting.refetch({ cancelRefetch: false });
          }}
        >
          {t("buttons.refresh")}
        </Button>
      }
      onCancel={onClose}
    >
      {!setting.isPending && !setting.isFetching && (
        <p>
          {regions === undefined
            ? t("purchase_options.filter_unknown")
            : regions.length
              ? t("purchase_options.filter", { regions: regions.join(", ") })
              : t("purchase_options.all_regions")}
        </p>
      )}
      {lookup.isPending || lookup.isFetching ? (
        <p role="status">{t("purchase_options.loading")}</p>
      ) : lookup.isError ? (
        <p role="alert">{t("purchase_options.error")}</p>
      ) : lookup.data?.length ? (
        <>
          <ul>
            {lookup.data.map((option) => (
              <li key={JSON.stringify(option)} style={{ marginBottom: 8, overflowWrap: "anywhere" }}>
                <strong>{option.store}</strong>
                <div>
                  {option.ships_to.length
                    ? t("purchase_options.ships_to", { regions: option.ships_to.join(", ") })
                    : t("purchase_options.shipping_unknown")}
                </div>
                <a href={option.url} target="_blank" rel="noopener noreferrer">
                  {option.url}
                </a>
              </li>
            ))}
          </ul>
          <p>{t("purchase_options.availability")}</p>
        </>
      ) : (
        <p>{t("purchase_options.empty")}</p>
      )}
    </Modal>
  );
}

export function PurchaseOptionsButton({ filament, small }: { filament: IFilament; small?: boolean }) {
  const opener = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const t = useTranslate();
  const enabled = useGetSetting("purchase_links_enabled");
  if (enabled.isPending || !parseBooleanSettingValue(enabled.data?.value, true)) return null;

  function close() {
    setOpen(false);
    opener.current?.focus({ preventScroll: true });
  }
  return (
    <>
      <Button ref={opener} size={small ? "small" : undefined} onClick={() => setOpen(true)}>
        {t("purchase_options.button")}
      </Button>
      {open && <PurchaseOptionsDialog filament={filament} onClose={close} />}
    </>
  );
}
