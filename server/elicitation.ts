import type { ProviderPermissionResponse } from "@getpaseo/plugin/server/provider";
import type { JsonValue } from "./json-types.js";

export interface ParsedElicitationOption {
  constValue: string;
  label: string;
  description?: string;
}

export interface ParsedElicitationField {
  key: string;
  otherKey?: string;
  kind: "single_select" | "multi_select" | "boolean" | "string" | "number" | "integer";
  question: string;
  header: string;
  options: ParsedElicitationOption[];
  multiSelect: boolean;
  allowOther: boolean;
  allowEmpty: boolean;
  required: boolean;
  placeholder?: string;
}

export interface ParsedElicitationForm {
  callId?: string;
  message: string;
  fields: ParsedElicitationField[];
  paseoQuestions: JsonValue;
}

export type AcpElicitationResponse =
  | { action: "accept"; content: Record<string, string | number | boolean | string[]> }
  | { action: "decline" }
  | { action: "cancel" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function extractOptionList(schema: Record<string, unknown>): ParsedElicitationOption[] {
  const choiceList = Array.isArray(schema.oneOf)
    ? schema.oneOf
    : Array.isArray(schema.anyOf)
      ? schema.anyOf
      : null;

  if (choiceList) {
    const out: ParsedElicitationOption[] = [];
    for (const item of choiceList) {
      if (!isRecord(item)) continue;
      const constVal =
        typeof item.const === "string"
          ? item.const
          : typeof item.const === "number" || typeof item.const === "boolean"
            ? String(item.const)
            : null;
      if (constVal === null) continue;
      const label = readString(item.title) ?? constVal;
      const description = readString(item.description);
      out.push({
        constValue: constVal,
        label,
        ...(description ? { description } : {}),
      });
    }
    if (out.length > 0) return out;
  }

  if (Array.isArray(schema.enum)) {
    const enumNames = Array.isArray(schema.enumNames) ? schema.enumNames : [];
    const out: ParsedElicitationOption[] = [];
    for (let i = 0; i < schema.enum.length; i += 1) {
      const rawVal = schema.enum[i];
      if (typeof rawVal !== "string" && typeof rawVal !== "number" && typeof rawVal !== "boolean") {
        continue;
      }
      const constVal = String(rawVal);
      const label = readString(enumNames[i]) ?? constVal;
      out.push({ constValue: constVal, label });
    }
    return out;
  }

  return [];
}

function isPlainStringField(prop: Record<string, unknown>): boolean {
  if (prop.type !== "string") return false;
  return extractOptionList(prop).length === 0;
}

function isOptionField(prop: Record<string, unknown>): boolean {
  if (prop.type === "array" && isRecord(prop.items)) {
    return extractOptionList(prop.items).length > 0;
  }
  return extractOptionList(prop).length > 0;
}

function sortSchemaKeys(keys: string[]): string[] {
  const qIndex = (key: string): number | null => {
    const m = /^q(\d+)$/i.exec(key);
    return m ? Number(m[1]) : null;
  };
  return keys
    .map((key, idx) => ({ key, idx, q: qIndex(key) }))
    .sort((a, b) => {
      if (a.q !== null && b.q !== null) return a.q - b.q;
      if (a.q !== null) return -1;
      if (b.q !== null) return 1;
      return a.idx - b.idx;
    })
    .map((item) => item.key);
}

function makeShortHeader(key: string, title: string, index: number): string {
  const qMatch = /^q(\d+)$/i.exec(key);
  if (qMatch) return `Q${qMatch[1]}`;
  const clean = title.trim();
  if (clean.length > 0 && clean.length <= 18) return clean;
  if (key.length <= 18) return key;
  return `Q${index + 1}`;
}

/**
 * Parses an ACP `elicitation/create` (`mode: "form"`) request (including Antigravity CLI's
 * `ask_question` form schema with paired `qN` / `qN_other` fields) into Paseo's native
 * `QuestionFormCard` payload (`kind: "question"`, `input: { questions }`).
 */
export function parseElicitationFormRequest(params: unknown): ParsedElicitationForm | null {
  if (!isRecord(params)) return null;
  if (params.mode !== "form") return null;

  const schema = isRecord(params.requestedSchema) ? params.requestedSchema : null;
  const props = schema && isRecord(schema.properties) ? schema.properties : null;
  if (!props) return null;

  const requiredSet = new Set(
    Array.isArray(schema?.required)
      ? schema.required.filter((k): k is string => typeof k === "string")
      : [],
  );

  // Pair companion `<base>_other` free-text fields with their `<base>` option question
  const pairedOtherKeys = new Set<string>();
  const otherKeyByBase = new Map<string, string>();
  for (const [key, val] of Object.entries(props)) {
    if (!isRecord(val) || !isOptionField(val)) continue;
    const candidate = `${key}_other`;
    const otherProp = props[candidate];
    if (isRecord(otherProp) && isPlainStringField(otherProp)) {
      pairedOtherKeys.add(candidate);
      otherKeyByBase.set(key, candidate);
    }
  }

  const orderedKeys = sortSchemaKeys(
    Object.keys(props).filter((key) => !pairedOtherKeys.has(key)),
  );

  const fields: ParsedElicitationField[] = [];
  const usedQuestions = new Set<string>();
  const usedHeaders = new Set<string>();

  for (let i = 0; i < orderedKeys.length; i += 1) {
    const key = orderedKeys[i]!;
    const rawProp = props[key];
    if (!isRecord(rawProp)) continue;

    const baseTitle = readString(rawProp.title) ?? readString(rawProp.description) ?? key;
    let question = baseTitle;
    if (usedQuestions.has(question)) {
      question = `${baseTitle} (${key})`;
    }
    usedQuestions.add(question);

    let header = makeShortHeader(key, baseTitle, i);
    if (usedHeaders.has(header)) {
      header = `Q${i + 1}`;
    }
    usedHeaders.add(header);

    const required = requiredSet.has(key);
    const otherKey = otherKeyByBase.get(key);
    const otherProp = otherKey && isRecord(props[otherKey]) ? props[otherKey] : undefined;
    const otherPlaceholder = otherProp ? readString(otherProp.description) : undefined;

    if (rawProp.type === "array" && isRecord(rawProp.items)) {
      const options = extractOptionList(rawProp.items);
      if (options.length > 0) {
        fields.push({
          key,
          otherKey,
          kind: "multi_select",
          question,
          header,
          options,
          multiSelect: true,
          allowOther: Boolean(otherKey),
          allowEmpty: false,
          required,
          ...(otherPlaceholder ? { placeholder: otherPlaceholder } : {}),
        });
        continue;
      }
    }

    const singleOptions = extractOptionList(rawProp);
    if (singleOptions.length > 0) {
      fields.push({
        key,
        otherKey,
        kind: "single_select",
        question,
        header,
        options: singleOptions,
        multiSelect: false,
        allowOther: Boolean(otherKey),
        allowEmpty: false,
        required,
        ...(otherPlaceholder ? { placeholder: otherPlaceholder } : {}),
      });
      continue;
    }

    if (rawProp.type === "boolean") {
      fields.push({
        key,
        kind: "boolean",
        question,
        header,
        options: [
          { constValue: "true", label: "Yes" },
          { constValue: "false", label: "No" },
        ],
        multiSelect: false,
        allowOther: false,
        allowEmpty: false,
        required,
      });
      continue;
    }

    const kind: ParsedElicitationField["kind"] =
      rawProp.type === "integer"
        ? "integer"
        : rawProp.type === "number"
          ? "number"
          : "string";
    const placeholder = readString(rawProp.description);
    fields.push({
      key,
      kind,
      question,
      header,
      options: [],
      multiSelect: false,
      allowOther: true,
      allowEmpty: !required,
      required,
      ...(placeholder ? { placeholder } : {}),
    });
  }

  if (fields.length === 0) return null;

  const paseoQuestions: JsonValue = fields.map((field) => ({
    question: field.question,
    header: field.header,
    options: field.options.map((opt) => ({
      label: opt.label,
      ...(opt.description ? { description: opt.description } : {}),
    })),
    multiSelect: field.multiSelect,
    allowOther: field.allowOther,
    allowEmpty: field.allowEmpty,
    ...(field.placeholder ? { placeholder: field.placeholder } : {}),
  }));

  return {
    callId: readString(params.toolCallId),
    message: readString(params.message) ?? "",
    fields,
    paseoQuestions,
  };
}

/**
 * Losslessly extracts selected option `constValue`s plus trailing custom "Other" text from
 * Paseo's comma-joined multi-select string (`[...labels, otherText].join(", ")`), even when
 * individual option labels themselves contain `", "`.
 */
function parseMultiSelectAnswer(
  rawAnswer: string,
  options: readonly ParsedElicitationOption[],
): { selectedConsts: string[]; otherText: string } {
  const selectedConsts: string[] = [];
  const used = new Set<number>();
  // Match longest option labels first at the head of `remaining` to avoid prefix ambiguity.
  const orderedIndices = options
    .map((_, idx) => idx)
    .sort((a, b) => options[b]!.label.length - options[a]!.label.length);

  let remaining = rawAnswer.trim();
  while (remaining.length > 0) {
    let matchedIdx = -1;
    for (const idx of orderedIndices) {
      if (used.has(idx)) continue;
      const label = options[idx]!.label;
      if (remaining === label || remaining.startsWith(`${label}, `)) {
        matchedIdx = idx;
        break;
      }
    }
    if (matchedIdx < 0) break;

    used.add(matchedIdx);
    selectedConsts.push(options[matchedIdx]!.constValue);
    const label = options[matchedIdx]!.label;
    remaining = remaining === label ? "" : remaining.slice(label.length + 2).trim();
  }

  return { selectedConsts, otherText: remaining };
}

/**
 * Translates Paseo's `QuestionFormCard` `ProviderPermissionResponse` back into an ACP
 * `elicitation/create` JSON-RPC result (`{ action: "accept", content }` or `{ action: "decline" }`).
 */
export function buildElicitationResponseContent(
  form: ParsedElicitationForm,
  response: ProviderPermissionResponse,
): AcpElicitationResponse {
  if (response.behavior !== "allow") {
    return { action: "decline" };
  }

  const updatedInput = isRecord(response.updatedInput) ? response.updatedInput : null;
  const answers = updatedInput && isRecord(updatedInput.answers) ? updatedInput.answers : null;
  if (!answers) {
    return { action: "decline" };
  }

  const content: Record<string, string | number | boolean | string[]> = {};

  for (const field of form.fields) {
    const rawValue = answers[field.question] ?? answers[field.header] ?? answers[field.key];
    if (typeof rawValue !== "string") continue;
    const trimmed = rawValue.trim();

    if (field.kind === "single_select") {
      if (!trimmed) continue;
      const matched = field.options.find((opt) => opt.label === trimmed || opt.constValue === trimmed);
      if (matched) {
        content[field.key] = matched.constValue;
      } else if (field.otherKey) {
        content[field.otherKey] = trimmed;
      } else {
        content[field.key] = trimmed;
      }
      continue;
    }

    if (field.kind === "multi_select") {
      if (!trimmed) continue;
      const { selectedConsts, otherText } = parseMultiSelectAnswer(trimmed, field.options);
      if (selectedConsts.length > 0) {
        content[field.key] = selectedConsts;
      }
      if (otherText) {
        if (field.otherKey) {
          content[field.otherKey] = otherText;
        } else {
          content[field.key] = [...selectedConsts, otherText];
        }
      }
      continue;
    }

    if (field.kind === "boolean") {
      const lower = trimmed.toLowerCase();
      if (lower === "yes" || lower === "true") {
        content[field.key] = true;
      } else if (lower === "no" || lower === "false") {
        content[field.key] = false;
      }
      continue;
    }

    if (field.kind === "number" || field.kind === "integer") {
      if (!trimmed) continue;
      const num = Number(trimmed);
      if (Number.isFinite(num)) {
        content[field.key] = field.kind === "integer" ? Math.trunc(num) : num;
      }
      continue;
    }

    if (trimmed || field.required) {
      content[field.key] = trimmed;
    }
  }

  return { action: "accept", content };
}
