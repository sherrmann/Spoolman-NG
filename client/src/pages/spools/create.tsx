import { DATE_TIME_FORMAT } from "../../utils/dateFormat";
import { MinusOutlined, PlusOutlined } from "@ant-design/icons";
import { Create, useForm } from "@refinedev/antd";
import { HttpError, IResourceComponentsProps, useTranslate } from "@refinedev/core";
import { Alert, Button, DatePicker, Divider, Form, Input, InputNumber, Radio, Select, Typography } from "antd";
import TextArea from "antd/es/input/TextArea";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import { useEffect, useMemo, useState } from "react";
import { ExtraFieldFormItem, ParsedExtras, StringifiedExtras } from "../../components/extraFields";
import { useSpoolmanLocations } from "../../components/otherModels";
import SpoolIcon from "../../components/spoolIcon";
import { StickyFooterBar } from "../../components/stickyFooterBar";
import { searchMatches } from "../../utils/filtering";
import { useLocations } from "../locations/functions";
import "../../utils/overrides.css";
import { formatNumberOnUserInput, numberParser, numberParserAllowEmpty } from "../../utils/parsing";
import { EntityType, useGetFields } from "../../utils/queryFields";
import { useGetPrinters } from "../../utils/queryPrinters";
import { getCurrencySymbol, useCurrency } from "../../utils/settings";
import { createFilamentFromExternal } from "../filaments/functions";
import { OnOrderBanner } from "../orders/onOrderBanner";
import { FilamentColor, useGetFilamentSelectOptions } from "./functions";
import { ISpool, ISpoolParsedExtras, WeightToEnter } from "./model";
import { SpoolCatalogFields } from "./catalogFields";
import { correctOverweight, displayForMode, usedWeightFromEntered } from "./weightCalc";

dayjs.extend(utc);

interface CreateOrCloneProps {
  mode: "create" | "clone";
}

type ISpoolRequest = Omit<ISpoolParsedExtras, "id" | "registered" | "used_weight"> & {
  filament_id: number | string;
  used_weight?: number;
  measured_weight?: number;
};

export const SpoolCreate = (props: IResourceComponentsProps & CreateOrCloneProps) => {
  const t = useTranslate();
  const extraFields = useGetFields(EntityType.spool);
  const currency = useCurrency();

  const { form, formProps, formLoading, onFinish, redirect } = useForm<
    ISpool,
    HttpError,
    ISpoolRequest,
    ISpoolParsedExtras
  >({
    redirect: false,
    warnWhenUnsavedChanges: false,
  });
  if (!formProps.initialValues) {
    formProps.initialValues = {};
  }

  const initialWeightValue = Form.useWatch("initial_weight", form);
  const spoolWeightValue = Form.useWatch("spool_weight", form);

  if (props.mode === "clone") {
    // Clear out the values that we don't want to clone
    formProps.initialValues.first_used = null;
    formProps.initialValues.last_used = null;
    formProps.initialValues.used_weight = 0;

    // Fix the filament_id
    if (formProps.initialValues.filament) {
      formProps.initialValues.filament_id = formProps.initialValues.filament.id;
    }

    // Parse the extra fields from string values into real types
    formProps.initialValues = ParsedExtras(formProps.initialValues);
  }

  // If the query variable filament_id is set, set the filament_id field to that value.
  // Numeric ids are internal filaments; a non-numeric id preselects an external
  // (SpoolmanDB) filament, which this form creates together with the spool on save —
  // the Scan-to-Spool catalog handoff uses that (#361).
  const query = new URLSearchParams(window.location.search);
  const filament_id = query.get("filament_id");
  if (filament_id) {
    const numeric = parseInt(filament_id);
    formProps.initialValues.filament_id =
      Number.isNaN(numeric) || String(numeric) !== filament_id ? filament_id : numeric;
  }

  // Scan-to-Spool handoff (#361): optional prefills plus a review banner.
  const scanArticleNumber = query.get("article_number");
  if (scanArticleNumber && formProps.initialValues.article_number === undefined) {
    formProps.initialValues.article_number = scanArticleNumber;
  }
  const scanSpoolType = query.get("spool_type");
  if (
    scanSpoolType &&
    ["plastic", "cardboard", "metal"].includes(scanSpoolType) &&
    formProps.initialValues.spool_type === undefined
  ) {
    formProps.initialValues.spool_type = scanSpoolType;
  }
  const scanLotNr = query.get("lot_nr");
  if (scanLotNr && formProps.initialValues.lot_nr === undefined) {
    formProps.initialValues.lot_nr = scanLotNr;
  }
  const fromScan = query.get("from_scan") === "1";

  //
  // Set up the filament selection options
  //
  const {
    options: filamentOptions,
    internalSelectOptions,
    externalSelectOptions,
    allExternalFilaments,
  } = useGetFilamentSelectOptions();

  const selectedFilamentID = Form.useWatch("filament_id", form);
  const selectedFilament = useMemo(() => {
    // id is a number of it's an internal filament, and a string of it's an external filament.
    if (typeof selectedFilamentID === "number") {
      return (
        internalSelectOptions?.find((obj) => {
          return obj.value === selectedFilamentID;
        }) ?? null
      );
    } else if (typeof selectedFilamentID === "string") {
      return (
        externalSelectOptions?.find((obj) => {
          return obj.value === selectedFilamentID;
        }) ?? null
      );
    } else {
      return null;
    }
  }, [selectedFilamentID, internalSelectOptions, externalSelectOptions]);

  //
  // Submit handler
  //

  const handleSubmit = async (redirectTo: "list" | "edit" | "create") => {
    const values: ISpoolRequest = StringifiedExtras(await form.validateFields());
    if (weightToEnter === WeightToEnter.measured_weight && hasEnteredMeasurement && Number.isFinite(enteredValue)) {
      delete values.used_weight;
      delete values.remaining_weight;
      values.measured_weight = enteredValue;
    } else if ((values.used_weight ?? 0) < 0) {
      // Preserve the existing overweight correction for the derived net inputs (#61).
      const corrected = correctOverweight(values.used_weight ?? 0, values.initial_weight ?? getFilamentWeight());
      values.used_weight = corrected.used;
      values.initial_weight = corrected.initial;
    }
    if (selectedFilament?.is_internal === false) {
      // Filament ID being a string indicates its an external filament.
      // If so, we should first create the internal filament version, then create the spool(s)
      const externalFilament = allExternalFilaments?.find((f) => f.id === values.filament_id);
      if (!externalFilament) {
        throw new Error("Unknown external filament");
      }
      const internalFilament = await createFilamentFromExternal(externalFilament);
      values.filament_id = internalFilament.id;
    }

    if (quantity > 1) {
      const submit = Array(quantity).fill(values);
      // queue multiple creates this way for now Refine doesn't seem to map Arrays to createMany or multiple creates like it says it does
      submit.forEach(async (r) => await onFinish(r));
    } else {
      await onFinish(values);
    }

    redirect(redirectTo);
  };

  // Use useEffect to update the form's initialValues when the extra fields are loaded
  // This is necessary because the form is rendered before the extra fields are loaded
  useEffect(() => {
    extraFields.data?.forEach((field) => {
      if (formProps.initialValues && field.default_value) {
        const parsedValue = JSON.parse(field.default_value as string);
        form.setFieldsValue({ extra: { [field.key]: parsedValue } });
      }
    });
  }, [form, extraFields.data, formProps.initialValues]);

  //
  // Weight calculations
  //

  const [weightToEnter, setWeightToEnter] = useState(1);
  // #66: the value the user typed in the active weight mode is the source of truth. used_weight is
  // derived from it (below), so editing initial/spool weight later recomputes used_weight instead of
  // silently drifting what the user entered.
  const [enteredValue, setEnteredValue] = useState(0);
  // Switching modes shows a calculated preview. Only a typed reading is a measurement.
  const [hasEnteredMeasurement, setHasEnteredMeasurement] = useState(false);

  useEffect(() => {
    const newFilamentWeight = selectedFilament?.weight || 0;
    const newSpoolWeight = selectedFilament?.spool_weight || 0;
    if (newFilamentWeight > 0) {
      form.setFieldValue("initial_weight", newFilamentWeight);
    }
    if (newSpoolWeight > 0) {
      form.setFieldValue("spool_weight", newSpoolWeight);
    }
  }, [selectedFilament]);

  const locations = useSpoolmanLocations(true);
  const printers = useGetPrinters();
  const settingsLocation = useLocations();
  const [newLocation, setNewLocation] = useState("");

  const allLocations = [...(settingsLocation || [])];
  locations?.data?.forEach((loc) => {
    if (!allLocations.includes(loc)) {
      allLocations.push(loc);
    }
  });
  if (newLocation.trim() && !allLocations.includes(newLocation)) {
    allLocations.push(newLocation.trim());
  }

  const [quantity, setQuantity] = useState(1);
  const incrementQty = () => {
    setQuantity(quantity + 1);
  };

  const decrementQty = () => {
    setQuantity(quantity - 1);
  };

  const getSpoolWeight = (): number => {
    return spoolWeightValue ?? selectedFilament?.spool_weight ?? 0;
  };

  const getFilamentWeight = (): number => {
    return initialWeightValue ?? selectedFilament?.weight ?? 0;
  };

  const getGrossWeight = (): number => {
    const net_weight = getFilamentWeight();
    const spool_weight = getSpoolWeight();
    return net_weight + spool_weight;
  };

  // #66: derive the net used_weight from the entered value + current weights, so a later change to
  // initial/spool weight recomputes used_weight while preserving the entered value.
  const usedWeight = usedWeightFromEntered(weightToEnter, enteredValue, getFilamentWeight(), getSpoolWeight());

  // Switch weight mode, converting the entered value into the new mode so the shown number stays
  // consistent (e.g. switching from Used 400 to Remaining shows the equivalent remaining weight).
  const switchWeightMode = (newMode: number) => {
    setEnteredValue(displayForMode(newMode, usedWeight, getFilamentWeight(), getSpoolWeight()));
    setHasEnteredMeasurement(false);
    setWeightToEnter(newMode);
  };

  // Keep the hidden used_weight form field in sync with the derived value.
  useEffect(() => {
    form.setFieldValue("used_weight", usedWeight);
  }, [form, usedWeight]);

  const getMeasuredWeight = (): number => {
    const grossWeight = getGrossWeight();

    return grossWeight - usedWeight;
  };

  const getRemainingWeight = (): number => {
    const initial_weight = getFilamentWeight();

    return initial_weight - usedWeight;
  };

  const isMeasuredWeightEnabled = (): boolean => {
    if (!isRemainingWeightEnabled()) {
      return false;
    }

    const spool_weight = spoolWeightValue;

    return spool_weight || selectedFilament?.spool_weight ? true : false;
  };

  const isRemainingWeightEnabled = (): boolean => {
    const initial_weight = initialWeightValue;

    if (initial_weight) {
      return true;
    }

    return selectedFilament?.weight ? true : false;
  };

  useEffect(() => {
    // If the active mode is no longer valid (e.g. the new filament has no spool weight), fall back a
    // mode — converting the entered value so used_weight is preserved (#66).
    if (weightToEnter >= WeightToEnter.measured_weight && !isMeasuredWeightEnabled()) {
      switchWeightMode(WeightToEnter.remaining_weight);
      return;
    }
    if (weightToEnter >= WeightToEnter.remaining_weight && !isRemainingWeightEnabled()) {
      switchWeightMode(WeightToEnter.used_weight);
    }
  }, [selectedFilament]);

  return (
    <Create
      title={props.mode === "create" ? t("spool.titles.create") : t("spool.titles.clone")}
      isLoading={formLoading}
      footerButtons={() => (
        <StickyFooterBar>
          <div
            style={{ display: "flex", backgroundColor: "#141414", border: "1px solid #424242", borderRadius: "6px" }}
          >
            <Button type="text" style={{ padding: 0, width: 32, height: 32 }} onClick={decrementQty}>
              <MinusOutlined />
            </Button>
            <InputNumber name="Quantity" min={1} id="qty-input" controls={false} value={quantity}></InputNumber>
            <Button type="text" style={{ padding: 0, width: 32, height: 32 }} onClick={incrementQty}>
              <PlusOutlined />
            </Button>
          </div>
          <Button type="primary" onClick={() => handleSubmit("list")}>
            {t("buttons.save")}
          </Button>
          <Button type="primary" onClick={() => handleSubmit("create")}>
            {t("buttons.saveAndAdd")}
          </Button>
        </StickyFooterBar>
      )}
    >
      {/* onFinish → Save so pressing Enter in a field submits the form (#127). */}
      <Form {...formProps} layout="vertical" onFinish={() => handleSubmit("list")}>
        {fromScan && <Alert type="info" showIcon style={{ marginBottom: 16 }} message={t("intake.prefilled_banner")} />}
        <Form.Item
          label={t("spool.fields.first_used")}
          name={["first_used"]}
          rules={[
            {
              required: false,
            },
          ]}
          getValueProps={(value) => ({
            value: value ? dayjs(value) : undefined,
          })}
        >
          <DatePicker showTime format={DATE_TIME_FORMAT} />
        </Form.Item>
        <Form.Item
          label={t("spool.fields.last_used")}
          name={["last_used"]}
          rules={[
            {
              required: false,
            },
          ]}
          getValueProps={(value) => ({
            value: value ? dayjs(value) : undefined,
          })}
        >
          <DatePicker showTime format={DATE_TIME_FORMAT} />
        </Form.Item>
        <Form.Item
          label={t("spool.fields.filament")}
          name={["filament_id"]}
          rules={[
            {
              required: true,
            },
          ]}
        >
          {/* Auto-focus the filament picker — the primary field to start a spool (#127). */}
          <Select
            autoFocus
            options={filamentOptions}
            showSearch
            filterOption={(input, option) => typeof option?.label === "string" && searchMatches(input, option?.label)}
            // #126: draw a colour swatch beside each option so filaments that differ only by colour
            // are distinguishable. The label stays a plain string (search/filter above use it); the
            // swatch is scaled down to fit a dropdown row.
            optionRender={(oriOption) => (
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span style={{ display: "inline-flex", flex: "0 0 auto", fontSize: "0.6em" }}>
                  <SpoolIcon color={(oriOption.data as { colorObj?: FilamentColor }).colorObj} no_margin />
                </span>
                <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{oriOption.label}</span>
              </div>
            )}
          />
        </Form.Item>
        {/* #298 US3: the chosen filament has an outstanding order line — offer to complete it
            without leaving the spool-create form. */}
        {selectedFilament?.on_order && <OnOrderBanner filament={selectedFilament} />}
        {selectedFilament?.is_internal === false && (
          <Alert message={t("spool.fields_help.external_filament")} type="info" />
        )}
        <Form.Item
          label={t("spool.fields.price")}
          help={t("spool.fields_help.price")}
          name={["price"]}
          rules={[
            {
              required: false,
              type: "number",
              min: 0,
            },
          ]}
        >
          <InputNumber
            addonAfter={getCurrencySymbol(undefined, currency)}
            precision={2}
            formatter={formatNumberOnUserInput}
            parser={numberParserAllowEmpty}
          />
        </Form.Item>
        <Form.Item
          label={t("spool.fields.initial_weight")}
          help={t("spool.fields_help.initial_weight")}
          name={["initial_weight"]}
          rules={[
            {
              required: false,
              type: "number",
              min: 0,
            },
          ]}
        >
          <InputNumber
            addonAfter="g"
            precision={1}
            formatter={formatNumberOnUserInput}
            parser={numberParserAllowEmpty}
          />
        </Form.Item>

        <Form.Item
          label={t("spool.fields.spool_weight")}
          help={t("spool.fields_help.spool_weight")}
          name={["spool_weight"]}
          rules={[
            {
              required: false,
              type: "number",
              min: 0,
            },
          ]}
        >
          <InputNumber
            addonAfter="g"
            precision={1}
            formatter={formatNumberOnUserInput}
            parser={numberParserAllowEmpty}
          />
        </Form.Item>

        <Form.Item hidden={true} name={["used_weight"]} initialValue={0}>
          <InputNumber value={usedWeight} />
        </Form.Item>

        <Form.Item label={t("spool.fields.weight_to_use")} help={t("spool.fields_help.weight_to_use")}>
          <Radio.Group
            onChange={(value) => {
              switchWeightMode(value.target.value);
            }}
            defaultValue={WeightToEnter.used_weight}
            value={weightToEnter}
          >
            <Radio.Button value={WeightToEnter.used_weight}>{t("spool.fields.used_weight")}</Radio.Button>
            <Radio.Button value={WeightToEnter.remaining_weight} disabled={!isRemainingWeightEnabled()}>
              {t("spool.fields.remaining_weight")}
            </Radio.Button>
            <Radio.Button value={WeightToEnter.measured_weight} disabled={!isMeasuredWeightEnabled()}>
              {t("spool.fields.measured_weight")}
            </Radio.Button>
          </Radio.Group>
        </Form.Item>

        <Form.Item label={t("spool.fields.used_weight")} help={t("spool.fields_help.used_weight")} initialValue={0}>
          <InputNumber
            min={0}
            addonAfter="g"
            precision={1}
            formatter={formatNumberOnUserInput}
            parser={numberParser}
            disabled={weightToEnter != WeightToEnter.used_weight}
            value={usedWeight}
            onChange={(value) => {
              setEnteredValue(value ?? 0);
            }}
          />
        </Form.Item>
        <Form.Item
          label={t("spool.fields.remaining_weight")}
          help={t("spool.fields_help.remaining_weight")}
          initialValue={0}
        >
          <InputNumber
            min={0}
            addonAfter="g"
            precision={1}
            formatter={formatNumberOnUserInput}
            parser={numberParser}
            disabled={weightToEnter != WeightToEnter.remaining_weight}
            value={getRemainingWeight()}
            onChange={(value) => {
              setEnteredValue(value ?? 0);
            }}
          />
        </Form.Item>
        <Form.Item
          label={t("spool.fields.measured_weight")}
          help={t("spool.fields_help.measured_weight")}
          initialValue={0}
        >
          <InputNumber
            min={0}
            addonAfter="g"
            precision={1}
            formatter={formatNumberOnUserInput}
            parser={numberParser}
            disabled={weightToEnter != WeightToEnter.measured_weight}
            value={getMeasuredWeight()}
            onChange={(value) => {
              setEnteredValue(value ?? 0);
              setHasEnteredMeasurement(value !== null);
            }}
          />
        </Form.Item>
        <Form.Item
          label={t("spool.fields.location")}
          help={t("spool.fields_help.location")}
          name={["location"]}
          rules={[
            {
              required: false,
            },
          ]}
        >
          <Select
            dropdownRender={(menu) => (
              <>
                {menu}
                <Divider style={{ margin: "8px 0" }} />
                <Input
                  placeholder={t("spool.form.new_location_prompt")}
                  value={newLocation}
                  onChange={(event) => setNewLocation(event.target.value)}
                />
              </>
            )}
            loading={locations.isLoading}
            options={allLocations.map((item) => ({ label: item, value: item }))}
          />
        </Form.Item>
        {/* Printer assignment (#75): only shown once at least one printer exists, keeping the form
            uncluttered for users who don't track printers. Managed from Settings → Printers. */}
        {printers.data && printers.data.length > 0 && (
          <Form.Item label={t("spool.fields.printer")} help={t("spool.fields_help.printer")} name={["printer_id"]}>
            <Select
              allowClear
              loading={printers.isLoading}
              options={printers.data.map((p) => ({ label: p.name, value: p.id }))}
            />
          </Form.Item>
        )}
        <SpoolCatalogFields filament={selectedFilament} />
        <Form.Item
          label={t("spool.fields.lot_nr")}
          help={t("spool.fields_help.lot_nr")}
          name={["lot_nr"]}
          rules={[
            {
              required: false,
            },
          ]}
        >
          <Input maxLength={64} />
        </Form.Item>
        <Form.Item
          label={t("spool.fields.diameter")}
          help={t("spool.fields_help.diameter")}
          name={["diameter"]}
          rules={[
            {
              required: false,
              type: "number",
              min: 0,
            },
          ]}
        >
          {/* #101: optional measured diameter; empty falls back to the filament's diameter. */}
          <InputNumber
            addonAfter="mm"
            precision={2}
            formatter={formatNumberOnUserInput}
            parser={numberParserAllowEmpty}
          />
        </Form.Item>
        <Form.Item
          label={t("spool.fields.comment")}
          name={["comment"]}
          rules={[
            {
              required: false,
            },
          ]}
        >
          <TextArea maxLength={1024} />
        </Form.Item>
        <Typography.Title level={5}>{t("settings.extra_fields.tab")}</Typography.Title>
        {extraFields.data?.map((field, index) => (
          <ExtraFieldFormItem key={index} field={field} />
        ))}
        {/* Off-screen submit button so Enter submits the form (#127); the visible Save buttons are in
            footerButtons, outside the <Form>. */}
        <button
          type="submit"
          aria-hidden
          tabIndex={-1}
          style={{ position: "absolute", left: -9999, width: 1, height: 1 }}
        />
      </Form>
    </Create>
  );
};

export default SpoolCreate;
