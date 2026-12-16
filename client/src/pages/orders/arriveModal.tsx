import { useInvalidate, useList, useTranslate } from "@refinedev/core";
import { Checkbox, InputNumber, message, Modal, notification, Select, Spin, Switch, Typography } from "antd";
import { useEffect, useMemo, useRef, useState } from "react";
import { apiFetch } from "../../utils/authReloadHandler";
import { parseJsonWithBigIntIds } from "../../utils/bigintJson";
import { getAPIURL } from "../../utils/url";
import { getFilamentName } from "../home/analytics";
import { IFilament } from "../filaments/model";
import { ILocation } from "../locations/model";
import { IOrder } from "./model";
import "./orders.css";

const { Text } = Typography;

// One order line as the dialog sees it: the user's editable delivered `quantity` (defaulting to
// `outstanding`, the full remaining count on the line) and whether it's checked at all.
export interface ArriveLineInput {
  line_id: number;
  quantity: number;
  outstanding: number;
  selected: boolean;
}

interface ArriveBody {
  lines: { line_id: number; expected_quantity: number; quantity?: number }[];
  create_spools: boolean;
  location_id?: number;
}

/**
 * Pure POST /order/{id}/arrive body builder (#298 US3). A delivered quantity below a line's
 * outstanding count splits it (quantity included); a full delivery omits `quantity` so the whole
 * line simply gets an `arrived_at`. Unselected or zero-quantity lines are dropped entirely —
 * omitting `lines` on the wire means "arrive everything", which isn't what an unchecked row means.
 * Each selected line includes its reviewed outstanding quantity so a stale receipt is rejected.
 */
export function buildArriveBody(lines: ArriveLineInput[], createSpools: boolean, locationId?: number): ArriveBody {
  const body: ArriveBody = {
    lines: lines
      .filter((l) => l.selected && l.quantity > 0)
      .map((l) => ({
        line_id: l.line_id,
        expected_quantity: l.outstanding,
        ...(l.quantity < l.outstanding ? { quantity: l.quantity } : {}),
      })),
    create_spools: createSpools,
  };
  if (locationId !== undefined) body.location_id = locationId;
  return body;
}

interface RowState {
  selected: boolean;
  quantity: number;
}

interface Props {
  orderId: number;
  onClose: () => void;
}

/**
 * US3 split-arrival dialog (#298): a row per order line — a checkbox, the filament name, and (for
 * still-outstanding lines) a quantity `InputNumber` defaulting to the full outstanding count, with
 * a live "N of M outstanding" label and a split preview once the delivered amount is lowered.
 * Already-arrived lines render disabled with a ✓ and no input. `create_spools` (default on) and an
 * optional location sit below the list; submit POSTs `buildArriveBody`'s output to
 * /order/{id}/arrive and invalidates the order, filament, and spool lists so the Orders state pill,
 * the Low Stock pills, and the spool count all pick up the change. Matches
 * ui-review/orders-mock-D-arrival-split.png.
 *
 * Both entry points mount a new dialog for one order. Fetch a fresh snapshot for review on each
 * open and keep its outstanding quantities fixed throughout that receipt draft.
 */
export function ArriveModal({ orderId, onClose }: Props) {
  const t = useTranslate();
  const invalidate = useInvalidate();
  const [order, setOrder] = useState<IOrder>();
  const [loadError, setLoadError] = useState(false);
  const orderUrl = `${getAPIURL()}/order/${orderId}`;

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await apiFetch(orderUrl, { signal: controller.signal, cache: "no-store" });
        if (!response.ok) throw new Error("Failed to load order");
        const snapshot = parseJsonWithBigIntIds(await response.text()) as IOrder;
        if (String(snapshot?.id) !== String(orderId) || !Array.isArray(snapshot.lines)) {
          throw new Error("Unexpected order response");
        }
        if (!controller.signal.aborted) setOrder(snapshot);
      } catch {
        if (!controller.signal.aborted) setLoadError(true);
      }
    })();
    return () => controller.abort();
  }, [orderId, orderUrl]);

  const filaments = useList<IFilament>({ resource: "filament", pagination: { mode: "off" } });
  const filamentsById = useMemo(
    () => new Map((filaments.result?.data ?? []).map((f) => [f.id, f])),
    [filaments.result?.data],
  );

  const locations = useList<ILocation>({ resource: "locations", pagination: { mode: "off" } });

  const [rows, setRows] = useState<Record<number, RowState>>({});
  const [createSpools, setCreateSpools] = useState(true);
  const [locationId, setLocationId] = useState<number | undefined>(undefined);
  const [submitting, setSubmitting] = useState(false);
  const submitLocked = useRef(false);

  // The i18n template ("What arrived from order #{{number}}?") already supplies the "#" — the
  // fallback here must not add a second one (was rendering "##5" for a numberless order).
  const orderLabel = order ? (order.order_number ?? `${order.id}`) : "";

  const lineInputs: ArriveLineInput[] = order
    ? order.lines
        .filter((l) => !l.arrived_at)
        .map((l) => {
          const row = rows[l.id] ?? { selected: true, quantity: l.quantity };
          return { line_id: l.id, quantity: row.quantity, outstanding: l.quantity, selected: row.selected };
        })
    : [];
  const canSubmit = lineInputs.some((l) => l.selected && l.quantity > 0);

  const handleSubmit = async () => {
    if (!canSubmit || submitLocked.current) return;
    const body = buildArriveBody(lineInputs, createSpools, locationId);
    submitLocked.current = true;
    setSubmitting(true);
    let response: Response | undefined;
    let confirmed = false;
    try {
      response = await apiFetch(`${orderUrl}/arrive`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (response.ok) confirmed = Array.isArray((await response.json())?.spools);
    } catch {
      // A request or its response can be lost after the server has recorded the receipt.
    }

    if (response && [400, 401, 403, 422].includes(response.status)) {
      submitLocked.current = false;
      setSubmitting(false);
      message.error(t("orders.arrive_error"));
      return;
    }
    if (!confirmed) {
      const changed = response?.status === 404 || response?.status === 409;
      notification.warning({
        key: "order-receipt-review",
        message: t(changed ? "orders.arrive_changed" : "orders.arrive_unconfirmed"),
        duration: 0,
      });
    }
    // Replace any order request that began before the receipt. Keep stale row actions
    // behind the modal until the Orders list has settled.
    const refreshOrders = invalidate({
      resource: "order",
      invalidates: ["list"],
      invalidationOptions: { cancelRefetch: true },
    });
    for (const resource of ["filament", "spool"]) {
      void invalidate({ resource, invalidates: ["list"] });
    }
    await refreshOrders;
    onClose();
  };

  return (
    <Modal
      title={order ? t("orders.arrive_title", { number: orderLabel }) : t("orders.title")}
      open
      onCancel={() => {
        if (!submitLocked.current) onClose();
      }}
      onOk={handleSubmit}
      okText={t("orders.mark_arrived")}
      okButtonProps={{ disabled: !canSubmit }}
      cancelButtonProps={{ disabled: submitting }}
      confirmLoading={submitting}
      destroyOnClose
    >
      {loadError ? (
        <Text type="danger">{t("orders.arrive_load_error")}</Text>
      ) : !order ? (
        <div className="arrive-loading">
          <Spin />
        </div>
      ) : (
        <>
          <Text type="secondary">{t("orders.arrive_subtitle")}</Text>
          <div className="arrive-lines">
            {order.lines.map((line) => {
              const filament = filamentsById.get(line.filament_id);
              const name = filament ? getFilamentName(filament) : `#${line.filament_id}`;

              if (line.arrived_at) {
                return (
                  <div key={line.id} className="arrive-line arrive-line-disabled">
                    <Checkbox checked disabled />
                    <span className="arrive-line-name">{name}</span>
                    <span className="arrive-line-check">✓ {t("orders.arrived_check")}</span>
                  </div>
                );
              }

              const row = rows[line.id] ?? { selected: true, quantity: line.quantity };
              const outstanding = line.quantity;
              const delivered = row.quantity;
              return (
                <div key={line.id} className="arrive-line">
                  <Checkbox
                    checked={row.selected}
                    onChange={(e) =>
                      setRows((prev) => ({ ...prev, [line.id]: { ...row, selected: e.target.checked } }))
                    }
                  />
                  <span className="arrive-line-name">{name}</span>
                  <InputNumber
                    min={1}
                    max={outstanding}
                    value={delivered}
                    disabled={!row.selected}
                    onChange={(v) => setRows((prev) => ({ ...prev, [line.id]: { ...row, quantity: v ?? 1 } }))}
                  />
                  <span className="arrive-line-outstanding">{t("orders.n_of_m", { delivered, outstanding })}</span>
                  {row.selected && delivered < outstanding && (
                    <div className="arrive-split-preview">
                      {t("orders.split_preview", { delivered, rest: outstanding - delivered })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          <div className="arrive-create-spools">
            <Switch checked={createSpools} onChange={setCreateSpools} />
            <span>{t("orders.create_spools")}</span>
          </div>
          <div className="arrive-location">
            <Text>{t("orders.location")}</Text>
            <Select
              allowClear
              style={{ width: "100%" }}
              value={locationId}
              onChange={(v) => setLocationId(v ?? undefined)}
              loading={locations.query.isLoading}
              options={(locations.result?.data ?? []).map((l) => ({ label: l.name, value: l.id }))}
            />
          </div>
        </>
      )}
    </Modal>
  );
}

export default ArriveModal;
