import { z } from "zod";

/**
 * Invoice designs. A design is a template key plus a fully resolved set of options; the same
 * resolved design drives both the portal preview and the PDF (one renderer, one HTML), and the
 * resolved design is frozen onto each invoice at issue so later edits never change it.
 *
 * Options are closed vocabularies (enums, hex colours, short plain text). No CSS or HTML is ever
 * accepted from users; every value is mapped to CSS by the renderer.
 */

export const TEMPLATE_KEYS = ["classic", "modern", "corporate", "elegant", "bold"] as const;
export type TemplateKey = (typeof TEMPLATE_KEYS)[number];

/** Font stacks end in generic families so a server without the first choice still renders. */
export const FONT_STACKS = {
  helvetica: 'Arial, "Helvetica Neue", Helvetica, "Liberation Sans", sans-serif',
  verdana: 'Verdana, "DejaVu Sans", Geneva, sans-serif',
  trebuchet: '"Trebuchet MS", "Segoe UI", Tahoma, "DejaVu Sans", sans-serif',
  georgia: 'Georgia, "DejaVu Serif", "Times New Roman", serif',
  palatino: '"Palatino Linotype", Palatino, "Book Antiqua", "URW Palladio L", "Liberation Serif", serif',
  times: '"Times New Roman", Times, "Liberation Serif", serif',
} as const;
export type FontKey = keyof typeof FONT_STACKS;

const hex = z.string().regex(/^#[0-9a-fA-F]{6}$/, "must be a #RRGGBB colour");

const sectionsSchema = z.object({
  logo: z.boolean(),
  shipTo: z.boolean(),
  hsn: z.boolean(),
  amountInWords: z.boolean(),
  notes: z.boolean(),
  bankDetails: z.boolean(),
  paymentDetails: z.boolean(),
  stamp: z.boolean(),
  signature: z.boolean(),
});

export const SECTION_ORDER_KEYS = ["details", "parties", "items", "summary"] as const;
export type SectionOrderKey = (typeof SECTION_ORDER_KEYS)[number];

export const DEFAULT_SECTION_ORDER: readonly SectionOrderKey[] = ["details", "parties", "items", "summary"];

export const designOptionsSchema = z.object({
  primaryColor: hex,
  secondaryColor: hex,
  fontFamily: z.enum(Object.keys(FONT_STACKS) as [FontKey, ...FontKey[]]),
  fontSize: z.enum(["small", "medium", "large"]),
  /** Header arrangement; also decides the logo position. */
  headerLayout: z.enum(["logo-left", "logo-right", "centered", "banner"]),
  logoSize: z.enum(["small", "medium", "large"]),
  titleSize: z.enum(["medium", "large", "xlarge"]),
  titleColor: z.enum(["primary", "dark"]),
  titleCase: z.enum(["upper", "title"]),
  /** Invoice number, dates, terms and place of supply. */
  detailsStyle: z.enum(["boxes", "list", "bar"]),
  partiesStyle: z.enum(["boxed", "open", "cards"]),
  tableHeader: z.enum(["filled", "tinted", "underline", "outline"]),
  tableRows: z.enum(["lines", "striped", "plain"]),
  borderStyle: z.enum(["solid", "dashed", "none"]),
  corners: z.enum(["square", "rounded"]),
  divider: z.enum(["thin", "thick", "double", "none"]),
  totalsStyle: z.enum(["plain", "boxed", "filled"]),
  density: z.enum(["compact", "comfortable"]),
  sections: sectionsSchema,
  footerText: z.string().trim().max(200),
  footerStyle: z.enum(["line", "band", "plain"]),
  footerAlign: z.enum(["split", "center"]),
  /** Extended layout customisation (optional for backward compatibility with existing defaults & snapshots). */
  sectionOrder: z
    .array(z.enum(SECTION_ORDER_KEYS))
    .length(4)
    .refine((arr) => new Set(arr).size === 4, "sectionOrder must list each section once")
    .optional(),
  stampSize: z.enum(["small", "medium", "large"]).optional(),
  signatureSize: z.enum(["small", "medium", "large"]).optional(),
  signPlacement: z.enum(["right", "split", "left"]).optional(),
  companyAlign: z.enum(["left", "center", "right"]).optional(),
  titleText: z.string().trim().max(40).optional(),
  gstDisplay: z.enum(["columns", "combined"]).optional(),
  pageBackground: z.enum(["white", "warm", "cool"]).optional(),
});
export type DesignOptions = z.infer<typeof designOptionsSchema>;

/** Saved customisation: any subset of options (sections may be partial too). Unknown keys are refused. */
export const designPatchSchema = designOptionsSchema.extend({ sections: sectionsSchema.partial().strict() }).partial().strict();
export type DesignPatch = z.infer<typeof designPatchSchema>;

export interface ResolvedDesign {
  key: TemplateKey;
  /** Bumped if the meaning of an option ever changes, so old snapshots stay interpretable. */
  version: 1;
  options: DesignOptions;
  customId?: string;
  customName?: string;
}

const ALL_SECTIONS = {
  logo: true,
  shipTo: true,
  hsn: true,
  amountInWords: true,
  notes: true,
  bankDetails: true,
  paymentDetails: true,
  stamp: true,
  signature: true,
};

export const TEMPLATE_CATALOG: Record<TemplateKey, { name: string; description: string; defaults: DesignOptions }> = {
  classic: {
    name: "Default Template",
    description: "Your preserved original tax invoice layout: boxed details, bordered addresses and a clean table header.",
    defaults: {
      primaryColor: "#1f2937",
      secondaryColor: "#6b7280",
      fontFamily: "helvetica",
      fontSize: "medium",
      headerLayout: "logo-left",
      logoSize: "medium",
      titleSize: "large",
      titleColor: "dark",
      titleCase: "upper",
      detailsStyle: "boxes",
      partiesStyle: "boxed",
      tableHeader: "tinted",
      tableRows: "lines",
      borderStyle: "solid",
      corners: "square",
      divider: "thick",
      totalsStyle: "plain",
      density: "compact",
      sections: ALL_SECTIONS,
      footerText: "",
      footerStyle: "line",
      footerAlign: "split",
    },
  },
  modern: {
    name: "Modern Minimal",
    description: "Open white layout, a single teal accent, light rules and generous spacing.",
    defaults: {
      primaryColor: "#0f766e",
      secondaryColor: "#94a3b8",
      fontFamily: "trebuchet",
      fontSize: "medium",
      headerLayout: "logo-right",
      logoSize: "medium",
      titleSize: "xlarge",
      titleColor: "primary",
      titleCase: "title",
      detailsStyle: "list",
      partiesStyle: "open",
      tableHeader: "underline",
      tableRows: "plain",
      borderStyle: "none",
      corners: "rounded",
      divider: "none",
      totalsStyle: "plain",
      density: "comfortable",
      sections: ALL_SECTIONS,
      footerText: "",
      footerStyle: "plain",
      footerAlign: "center",
    },
  },
  corporate: {
    name: "Corporate",
    description: "Formal navy banner header, structured detail bar and a solid table header.",
    defaults: {
      primaryColor: "#1e3a8a",
      secondaryColor: "#64748b",
      fontFamily: "verdana",
      fontSize: "small",
      headerLayout: "banner",
      logoSize: "medium",
      titleSize: "large",
      titleColor: "primary",
      titleCase: "upper",
      detailsStyle: "bar",
      partiesStyle: "boxed",
      tableHeader: "filled",
      tableRows: "striped",
      borderStyle: "solid",
      corners: "square",
      divider: "thin",
      totalsStyle: "boxed",
      density: "compact",
      sections: ALL_SECTIONS,
      footerText: "",
      footerStyle: "band",
      footerAlign: "split",
    },
  },
  elegant: {
    name: "Elegant",
    description: "Centred letterhead, serif typography, double rules and refined spacing.",
    defaults: {
      primaryColor: "#7c2d12",
      secondaryColor: "#a8a29e",
      fontFamily: "palatino",
      fontSize: "medium",
      headerLayout: "centered",
      logoSize: "small",
      titleSize: "large",
      titleColor: "primary",
      titleCase: "upper",
      detailsStyle: "list",
      partiesStyle: "open",
      tableHeader: "outline",
      tableRows: "lines",
      borderStyle: "solid",
      corners: "square",
      divider: "double",
      totalsStyle: "plain",
      density: "comfortable",
      sections: ALL_SECTIONS,
      footerText: "",
      footerStyle: "line",
      footerAlign: "center",
    },
  },
  bold: {
    name: "Bold Modern",
    description: "Strong colour blocks, a large title, filled totals and high visual hierarchy.",
    defaults: {
      primaryColor: "#4338ca",
      secondaryColor: "#f59e0b",
      fontFamily: "helvetica",
      fontSize: "medium",
      headerLayout: "logo-left",
      logoSize: "large",
      titleSize: "xlarge",
      titleColor: "primary",
      titleCase: "upper",
      detailsStyle: "bar",
      partiesStyle: "cards",
      tableHeader: "filled",
      tableRows: "striped",
      borderStyle: "none",
      corners: "rounded",
      divider: "thick",
      totalsStyle: "filled",
      density: "comfortable",
      sections: ALL_SECTIONS,
      footerText: "",
      footerStyle: "band",
      footerAlign: "split",
    },
  },
};

export const isTemplateKey = (v: unknown): v is TemplateKey => typeof v === "string" && (TEMPLATE_KEYS as readonly string[]).includes(v);

/**
 * Template defaults overlaid with a saved patch. A stored patch that no longer validates (for
 * example an option removed in a later release) falls back to the defaults rather than failing.
 */
export function resolveDesign(key: TemplateKey, patch?: unknown): ResolvedDesign {
  const base = TEMPLATE_CATALOG[key].defaults;
  const p = designPatchSchema.safeParse(patch ?? {});
  const d = p.success ? p.data : {};
  return { key, version: 1, options: { ...base, ...d, sections: { ...base.sections, ...(d.sections ?? {}) } } };
}

/**
 * A design read back from an invoice snapshot. Snapshots store the full resolved options, so
 * this only re-validates them; invoices issued before designs existed render as Classic.
 */
export function designFromSnapshot(stored: unknown, legacyAccent?: string): ResolvedDesign {
  const s = stored as { key?: unknown; options?: unknown; customId?: unknown; customName?: unknown } | null | undefined;
  if (s && isTemplateKey(s.key)) {
    const full = designOptionsSchema.safeParse(s.options);
    const base = full.success ? { key: s.key, version: 1 as const, options: full.data } : resolveDesign(s.key, s.options);
    return {
      ...base,
      ...(typeof s.customId === "string" && { customId: s.customId }),
      ...(typeof s.customName === "string" && { customName: s.customName }),
    };
  }
  const accent = legacyAccent && /^#[0-9a-fA-F]{6}$/.test(legacyAccent) ? legacyAccent : undefined;
  return resolveDesign("classic", accent ? { primaryColor: accent } : {});
}
