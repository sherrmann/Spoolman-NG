import { useTranslate } from "@refinedev/core";
import { Form, Input, Select } from "antd";
import { IFilament } from "../filaments/model";

export function SpoolCatalogFields({
  filament,
}: {
  filament?: Pick<IFilament, "article_number" | "spool_type"> | null;
}) {
  const t = useTranslate();
  return (
    <>
      <Form.Item label={t("filament.fields.article_number")} name="article_number" normalize={(value) => value || null}>
        <Input maxLength={64} placeholder={filament?.article_number} />
      </Form.Item>
      <Form.Item label={t("filament.fields.spool_type")} name="spool_type" normalize={(value) => value ?? null}>
        <Select
          allowClear
          placeholder={filament?.spool_type && t(`filament.spool_type_options.${filament.spool_type}`)}
          options={["plastic", "cardboard", "metal"].map((value) => ({
            value,
            label: t(`filament.spool_type_options.${value}`),
          }))}
        />
      </Form.Item>
    </>
  );
}
