import { DATE_TIME_FORMAT } from "../../utils/dateFormat";
import { Edit, useForm, useSelect } from "@refinedev/antd";
import { HttpError, useTranslate, useInvalidate, useNavigation } from "@refinedev/core";
import {
  Alert,
  ColorPicker,
  DatePicker,
  Form,
  Input,
  InputNumber,
  message,
  Radio,
  Select,
  Typography,
  Space,
  Button,
} from "antd";
import TextArea from "antd/es/input/TextArea";
import dayjs from "dayjs";
import { useEffect, useState } from "react";
import { ExtraFieldFormItem, ParsedExtras, StringifiedExtrasForUpdate } from "../../components/extraFields";
import { FilamentImageSection } from "../../components/filamentImageUpload";
import { sampledFilamentColor } from "../../utils/imageTransform";
import { MultiColorPicker } from "../../components/multiColorPicker";
import { formatNumberOnUserInput, numberParser, numberParserAllowEmpty } from "../../utils/parsing";
import { EntityType, useGetFields } from "../../utils/queryFields";
import { getCurrencySymbol, useCurrency } from "../../utils/settings";
import { IVendor } from "../vendors/model";
import { getOrCreateVendorFromExternal } from "../vendors/functions";
import { ExternalFilament, fetchExternalProfile } from "../../utils/queryExternalDB";
import { FilamentCatalogFields } from "./catalogFields";
import { FilamentDeleteButton } from "./filamentDeleteButton";
import { filamentDisplayName } from "./functions";
import { IFilament, IFilamentParsedExtras } from "./model";

// What the form submits: extra values as JSON strings, with null for a field left empty.
// The API merges extra per key, so null is what clears a value.
type IFilamentRequest = Omit<IFilament, "extra"> & { extra?: { [key: string]: string | null } };

/*
The API returns the extra fields as JSON values, but we need to parse them into their real types
in order for Ant design's form to work properly. ParsedExtras does this for us.
We also need to stringify them again before sending them back to the API, which is done by overriding
the form's onFinish method. Form.Item's normalize should do this, but it doesn't seem to work.
*/

export const FilamentEdit = () => {
  const t = useTranslate();
  const [messageApi, contextHolder] = message.useMessage();
  const [hasChanged, setHasChanged] = useState(false);
  const extraFields = useGetFields(EntityType.filament);
  const currency = useCurrency();
  const [colorType, setColorType] = useState<"single" | "multi">("single");
  const [profileId, setProfileId] = useState("");
  const invalidate = useInvalidate();
  const { list } = useNavigation();

  const { form, formProps, saveButtonProps, id } = useForm<IFilament, HttpError, IFilamentRequest, IFilament>({
    liveMode: "manual",
    onLiveEvent() {
      // Warn the user if the filament has been updated since the form was opened
      messageApi.warning(t("filament.form.filament_updated"));
      setHasChanged(true);
    },
  });

  // Get vendor selection options
  const { selectProps } = useSelect<IVendor>({
    resource: "vendor",
    optionLabel: "name",
    pagination: { mode: "off" },
  });

  // Add the vendor_id field to the form
  if (formProps.initialValues) {
    formProps.initialValues["vendor_id"] = formProps.initialValues["vendor"]?.id;

    // Parse the extra fields from string values into real types
    formProps.initialValues = ParsedExtras(formProps.initialValues);
  }

  // Update colorType state
  useEffect(() => {
    if (formProps.initialValues?.multi_color_hexes) {
      setColorType("multi");
    } else {
      setColorType("single");
    }
  }, [formProps.initialValues?.multi_color_hexes]);

  // Override the form's onFinish method to stringify the extra fields
  const originalOnFinish = formProps.onFinish;
  formProps.onFinish = (allValues: IFilamentParsedExtras) => {
    if (allValues !== undefined && allValues !== null) {
      if (colorType == "single") {
        allValues.multi_color_hexes = "";
      }
      // Lot of stupidity here to make types work
      const stringifiedAllValues = StringifiedExtrasForUpdate<IFilamentParsedExtras>(allValues);
      originalOnFinish?.({
        extra: {},
        ...stringifiedAllValues,
      });
    }
  };

  const importFilament = async (filament: ExternalFilament) => {
    const vendor = await getOrCreateVendorFromExternal(filament.manufacturer);
    await invalidate({
      resource: "vendor",
      invalidates: ["list", "detail"],
    });

    setColorType(filament.color_hexes ? "multi" : "single");

    formProps.form?.setFieldsValue({
      name: filament.name,
      vendor_id: vendor.id,
      material: filament.material,
      density: filament.density,
      diameter: filament.diameter,
      weight: filament.weight,
      spool_weight: filament.spool_weight || undefined,
      color_hex: filament.color_hex,
      multi_color_hexes: filament.color_hexes?.join(",") || undefined,
      multi_color_direction: filament.multi_color_direction,
      settings_extruder_temp: filament.extruder_temp || undefined,
      settings_bed_temp: filament.bed_temp || undefined,
      settings_extruder_temp_min: filament.extruder_temp_min || undefined,
      settings_extruder_temp_max: filament.extruder_temp_max || undefined,
      settings_bed_temp_min: filament.bed_temp_min || undefined,
      settings_bed_temp_max: filament.bed_temp_max || undefined,
      spool_type: filament.spool_type,
      finish: filament.finish,
      pattern: filament.pattern,
      // Only carry a positive translucent/glow signal — false is indistinguishable from "unknown".
      translucent: filament.translucent || undefined,
      glow: filament.glow || undefined,
    } as Parameters<NonNullable<typeof formProps.form>["setFieldsValue"]>[0]);
  };

  const fetchProfile = async () => {
    if (!profileId) return;
    try {
      const filament = await fetchExternalProfile(profileId);
      await importFilament(filament);
      message.success(t("filament.form.import_3dfp_success"));
    } catch (err) {
      console.error(err);
      message.error(t("filament.form.import_3dfp_error"));
    }
  };

  return (
    <Edit
      saveButtonProps={saveButtonProps}
      canDelete={false}
      footerButtons={({ defaultButtons }) => (
        <>
          {/* Replaces Refine's default DeleteButton (disabled above via canDelete={false}): a
              filament with spools can't be deleted with a plain confirm -- the server 409s and
              names the spool count, which this dialog escalates to instead (#10b). Kept first,
              matching the original Delete-then-Save order of Refine's default footer. */}
          <FilamentDeleteButton
            filamentId={id}
            filamentName={
              formProps.initialValues ? filamentDisplayName(formProps.initialValues as IFilament) : undefined
            }
            disabled={!id}
            onSuccess={() => list("filament")}
          />
          {defaultButtons}
        </>
      )}
    >
      {contextHolder}
      <Form {...formProps} layout="vertical">
        <Form.Item
          label={t("filament.fields.id")}
          name={["id"]}
          rules={[
            {
              required: true,
            },
          ]}
        >
          <Input readOnly disabled />
        </Form.Item>
        <Form.Item
          label={t("filament.fields.registered")}
          name={["registered"]}
          rules={[
            {
              required: true,
            },
          ]}
          getValueProps={(value) => ({
            value: value ? dayjs(value) : undefined,
          })}
        >
          <DatePicker disabled showTime format={DATE_TIME_FORMAT} />
        </Form.Item>
        <Form.Item label={t("filament.form.import_3dfp")} help={t("filament.form.import_3dfp_help")}>
          <Space.Compact style={{ width: "100%" }}>
            <Input
              value={profileId}
              onChange={(e) => setProfileId(e.target.value)}
              onPressEnter={(e) => {
                e.preventDefault();
                fetchProfile();
              }}
              placeholder={t("filament.form.import_3dfp_placeholder")}
            />
            <Button type="primary" onClick={fetchProfile}>
              {t("filament.buttons.fetch")}
            </Button>
          </Space.Compact>
        </Form.Item>
        <Form.Item
          label={t("filament.fields.name")}
          help={t("filament.fields_help.name")}
          name={["name"]}
          rules={[
            {
              required: false,
            },
          ]}
        >
          <Input maxLength={64} />
        </Form.Item>
        <Form.Item
          label={t("filament.fields.vendor")}
          name={["vendor_id"]}
          rules={[
            {
              required: false,
            },
          ]}
          // Applying this to Form.Item Select's causes a cleared select to send null
          normalize={(value) => {
            if (value === undefined) {
              return null;
            }
            return value;
          }}
        >
          <Select
            {...selectProps}
            allowClear
            filterSort={(a, b) => {
              return a?.label && b?.label
                ? (a.label as string).localeCompare(b.label as string, undefined, { sensitivity: "base" })
                : 0;
            }}
            filterOption={(input, option) =>
              typeof option?.label === "string" && option?.label.toLowerCase().includes(input.toLowerCase())
            }
          />
        </Form.Item>
        <Form.Item label={t("filament.fields.color_hex")}>
          <Radio.Group
            onChange={(value) => {
              setColorType(value.target.value);
            }}
            defaultValue={colorType}
            value={colorType}
          >
            <Radio.Button value={"single"}>{t("filament.fields.single_color")}</Radio.Button>
            <Radio.Button value={"multi"}>{t("filament.fields.multi_color")}</Radio.Button>
          </Radio.Group>
        </Form.Item>
        {colorType == "single" && (
          <Form.Item
            name={"color_hex"}
            rules={[
              {
                required: false,
              },
            ]}
            getValueFromEvent={(e) => {
              return e?.toHex();
            }}
          >
            <ColorPicker />
          </Form.Item>
        )}
        {colorType == "multi" && (
          <Form.Item
            name={"multi_color_direction"}
            help={t("filament.fields_help.multi_color_direction")}
            rules={[
              {
                required: true,
              },
            ]}
            initialValue={"coaxial"}
          >
            <Radio.Group>
              <Radio.Button value={"coaxial"}>{t("filament.fields.coaxial")}</Radio.Button>
              <Radio.Button value={"longitudinal"}>{t("filament.fields.longitudinal")}</Radio.Button>
            </Radio.Group>
          </Form.Item>
        )}
        {colorType == "multi" && (
          <Form.Item
            name={"multi_color_hexes"}
            rules={[
              {
                required: false,
              },
            ]}
          >
            <MultiColorPicker min={2} max={14} />
          </Form.Item>
        )}
        {/* The photo (#88) is not a form value — it uploads/deletes immediately via its own
            endpoints — so this Form.Item is label-and-layout only (no name). */}
        <Form.Item label={t("filament.fields.image")} help={t("filament.fields_help.image")}>
          <FilamentImageSection
            filamentId={formProps.initialValues?.id}
            hasImage={formProps.initialValues?.has_image}
            onSample={
              colorType === "single"
                ? (hex) => form.setFieldValue("color_hex", sampledFilamentColor(hex, form.getFieldValue("color_hex")))
                : undefined
            }
          />
        </Form.Item>
        <Form.Item
          label={t("filament.fields.material")}
          help={t("filament.fields_help.material")}
          name={["material"]}
          rules={[
            {
              required: false,
            },
          ]}
        >
          <Input maxLength={64} />
        </Form.Item>
        <Form.Item
          label={t("filament.fields.price")}
          help={t("filament.fields_help.price")}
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
          label={t("filament.fields.density")}
          name={["density"]}
          rules={[
            {
              required: true,
              type: "number",
              max: 100,
            },
            {
              // Backend requires density > 0; reject 0 (numberParser turns an empty field into 0) with a
              // clear message instead of an opaque 422 (#67).
              validator: (_, value) =>
                value === undefined || value === null || value > 0
                  ? Promise.resolve()
                  : Promise.reject(new Error(t("filament.form.must_be_positive"))),
            },
          ]}
        >
          <InputNumber addonAfter="g/cm³" precision={2} formatter={formatNumberOnUserInput} parser={numberParser} />
        </Form.Item>
        <Form.Item
          label={t("filament.fields.diameter")}
          name={["diameter"]}
          rules={[
            {
              required: true,
              type: "number",
              max: 10,
            },
            {
              // Backend requires diameter > 0; reject 0 with a clear message instead of a 422 (#67).
              validator: (_, value) =>
                value === undefined || value === null || value > 0
                  ? Promise.resolve()
                  : Promise.reject(new Error(t("filament.form.must_be_positive"))),
            },
          ]}
        >
          <InputNumber addonAfter="mm" precision={2} formatter={formatNumberOnUserInput} parser={numberParser} />
        </Form.Item>
        <Form.Item
          label={t("filament.fields.weight")}
          help={t("filament.fields_help.weight")}
          name={["weight"]}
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
          label={t("filament.fields.spool_weight")}
          help={t("filament.fields_help.spool_weight")}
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
        <Form.Item
          label={t("filament.fields.low_stock_threshold")}
          help={t("filament.fields_help.low_stock_threshold")}
          name={["low_stock_threshold"]}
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
          label={t("filament.fields.reserve_count")}
          help={t("filament.fields_help.reserve_count")}
          name={["reserve_count"]}
          rules={[
            {
              required: false,
              type: "number",
              min: 0,
            },
          ]}
        >
          <InputNumber precision={0} />
        </Form.Item>
        <Form.Item
          label={t("filament.fields.settings_extruder_temp")}
          name={["settings_extruder_temp"]}
          rules={[
            {
              required: false,
              type: "number",
              min: 0,
            },
          ]}
        >
          <InputNumber addonAfter="°C" precision={0} />
        </Form.Item>
        <Form.Item
          label={t("filament.fields.settings_bed_temp")}
          name={["settings_bed_temp"]}
          rules={[
            {
              required: false,
              type: "number",
              min: 0,
            },
          ]}
        >
          <InputNumber addonAfter="°C" precision={0} />
        </Form.Item>
        <Form.Item
          label={t("filament.fields.settings_extruder_temp_range")}
          help={t("filament.fields_help.settings_extruder_temp_range")}
        >
          <Space.Compact>
            <Form.Item name={["settings_extruder_temp_min"]} noStyle rules={[{ type: "number", min: 0 }]}>
              <InputNumber precision={0} placeholder={t("filament.fields.temp_range_min")} />
            </Form.Item>
            <Form.Item name={["settings_extruder_temp_max"]} noStyle rules={[{ type: "number", min: 0 }]}>
              <InputNumber addonAfter="°C" precision={0} placeholder={t("filament.fields.temp_range_max")} />
            </Form.Item>
          </Space.Compact>
        </Form.Item>
        <Form.Item
          label={t("filament.fields.settings_bed_temp_range")}
          help={t("filament.fields_help.settings_bed_temp_range")}
        >
          <Space.Compact>
            <Form.Item name={["settings_bed_temp_min"]} noStyle rules={[{ type: "number", min: 0 }]}>
              <InputNumber precision={0} placeholder={t("filament.fields.temp_range_min")} />
            </Form.Item>
            <Form.Item name={["settings_bed_temp_max"]} noStyle rules={[{ type: "number", min: 0 }]}>
              <InputNumber addonAfter="°C" precision={0} placeholder={t("filament.fields.temp_range_max")} />
            </Form.Item>
          </Space.Compact>
        </Form.Item>
        <FilamentCatalogFields />
        <Form.Item
          label={t("filament.fields.article_number")}
          help={t("filament.fields_help.article_number")}
          name={["article_number"]}
          rules={[
            {
              required: false,
            },
          ]}
        >
          <Input maxLength={64} />
        </Form.Item>
        <Form.Item
          label={t("filament.fields.external_id")}
          name={["external_id"]}
          rules={[
            {
              required: false,
            },
          ]}
        >
          <Input maxLength={64} />
        </Form.Item>
        <Form.Item
          label={t("filament.fields.comment")}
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
      </Form>
      {hasChanged && <Alert description={t("filament.form.filament_updated")} type="warning" showIcon />}
    </Edit>
  );
};

export default FilamentEdit;
