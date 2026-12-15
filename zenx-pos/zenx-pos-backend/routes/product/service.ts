import { createHash } from "node:crypto";
import { z } from "zod";
import type { Account, AuthStore } from "../../models/auth/contracts.ts";
import {
  productCacheKey,
  productListCacheKey,
  productVersionKey,
  type JsonCache,
} from "../../models/cache/cache-aside.ts";
import type {
  ControlInput,
  ProductImage,
  ProductImageStorage,
  ProductImportFile,
  ProductImportRow,
  ProductImportStore,
  ProductInput,
  ProductSample,
  ProductStore,
  ProductWriteResult,
  VariantInput,
} from "../../models/product/contracts.ts";
import { parseCsv, PRODUCT_CSV_HEADER } from "../../models/product/csv.ts";
import { normalizeLegacyInput } from "../../middlewares/http/legacy-input.ts";
import { ApiError } from "../auth/service.ts";
const id = z.number().int().positive().safe(),
  flag = z.union([z.literal(0), z.literal(1)]),
  money = z.number().finite().min(0).nullable(),
  variant = z.object({
    variantCode: z.string().trim().min(1).max(100).nullish(),
    eanCode: z.string().trim().max(100).nullish(),
    packSize: z.string().trim().min(1).max(100),
    sizeId: id.nullable(),
    colourId: id.nullable(),
    basicCost: money,
    costPrice: money.optional(),
    mrp: money.optional(),
    salePrice: money,
    wholeSalePrice: money,
    dineInPrice: money.optional(),
    takeAwayPrice: money.optional(),
    vipPrice: money.optional(),
    salonDuration: z.number().int().min(0).nullable(),
    priority: id,
    status: flag,
  }),
  addVariantSchema = variant.extend({ productId: id }),
  updateVariantSchema = variant.extend({ variantId: id }),
  controls = z.object({
    productId: id,
    allowWeighingScale: flag,
    allowDecimals: flag,
    allowDiscount: flag,
    allowPriceOverride: flag,
    kotRequired: flag,
    kit: flag,
    dineInAvailable: flag.optional(),
    takeAwayAvailable: flag.optional(),
    isCombo: flag.optional(),
    isRawMaterial: flag.optional(),
  }),
  product = z.object({
    productCode: z.string().trim().min(1).max(100),
    productShortName: z.string().trim().min(1).max(100),
    productFullName: z.string().trim().min(1).max(200),
    dietaryType: z.enum(["veg", "non_veg", "not_applicable"]).optional(),
    eanCode: z.string().trim().max(100).nullish(),
    categoryId: id,
    subCategoryId: id.nullable(),
    brandId: id.nullable(),
    unitTypeId: id.nullable(),
    qoh: z.number().finite().min(0).nullable().optional(),
    hsnCode: z.string().regex(/^\d{2,8}$/),
    taxId: id,
    status: flag,
  }),
  productUpdate = product.omit({ qoh: true }).extend({ productId: id }),
  detail = z.object({ productId: id }),
  list = z.object({
    searchStr: z.string().trim().max(100).nullable(),
    categoryId: id.nullable(),
    subCategoryId: id.nullable(),
    brandId: id.nullable(),
    sizeId: id.nullable(),
    colourId: id.nullable(),
    taxId: id.nullable(),
    status: flag.nullable(),
    page: id.nullable(),
  }),
  norm = (v: string) => v.toLowerCase().replace(/[^a-z0-9]/g, ""),
  safe = (v: bigint | null) =>
    v === null
      ? null
      : (() => {
          const n = Number(v);
          if (!Number.isSafeInteger(n)) throw new Error("ID range");
          return n;
        })();
const addOnsSchema = z
  .array(
    z.object({
      name: z.string().trim().min(1).max(100).nullish(),
      price: z.number().finite().min(0).nullish(),
      priority: id.nullish(),
      status: flag.nullish(),
    }),
  )
  .max(100)
  .optional();

function parseAddOns(value: unknown) {
  const parsed = addOnsSchema.safeParse(
    value === undefined ? undefined : json(value, "Add-ons"),
  );
  if (!parsed.success) throw new ApiError(422, "Invalid product add-ons.");
  return parsed.data?.map((item, index) => ({
    name: item.name ?? null,
    price: item.price ?? 0,
    priority: item.priority ?? index + 1,
    status: item.status ?? 1,
  }));
}

function json(value: unknown, label: string) {
  if (value && typeof value === "object") return normalizeLegacyInput(value);
  if (typeof value !== "string")
    throw new ApiError(422, `${label} must be JSON.`);
  try {
    return normalizeLegacyInput(JSON.parse(value));
  } catch {
    throw new ApiError(422, `${label} must be valid JSON.`);
  }
}
export class ProductService {
  private readonly s: ProductStore;
  private readonly a: AuthStore;
  private readonly sample: ProductSample;
  private readonly images?: ProductImageStorage;
  private readonly base: string;
  private readonly cache?: JsonCache;
  private readonly ttl: number;
  private readonly per: number;
  private readonly scan: number;
  private readonly importer?: ProductImportStore;
  private readonly importLimit: number;
  constructor(
    s: ProductStore,
    a: AuthStore,
    sample: ProductSample,
    images?: ProductImageStorage,
    baseUrl = "",
    cache?: JsonCache,
    ttl = 60,
    per = 25,
    scan = 10_000,
    importer?: ProductImportStore,
    importLimit = 5_000,
  ) {
    if (!Number.isInteger(per) || per < 1 || per > 100)
      throw new Error("PRODUCT_PAGE_SIZE must be between 1 and 100.");
    if (!Number.isInteger(scan) || scan < per || scan > 100_000)
      throw new Error("PRODUCT_SCAN_LIMIT is invalid.");
    if (
      !Number.isInteger(importLimit) ||
      importLimit < 1 ||
      importLimit > 50_000
    )
      throw new Error("PRODUCT_IMPORT_ROW_LIMIT is invalid.");
    this.s = s;
    this.a = a;
    this.sample = sample;
    this.images = images;
    this.base = baseUrl.replace(/\/$/, "");
    this.cache = cache;
    this.ttl = ttl;
    this.per = per;
    this.scan = scan;
    this.importer = importer;
    this.importLimit = importLimit;
  }
  private async auth(a: Account, op: "view" | "add" | "edit") {
    const g = await this.a.listPermissions(a.client.id, a.user.roleId);
    if (
      !g.some(
        (x) =>
          x[op] === 1 && norm(x.subFeature ?? x.feature).includes("product"),
      )
    )
      throw new ApiError(
        403,
        "You do not have permission to perform this action.",
      );
  }
  private async invalidate(c: bigint) {
    await this.cache?.increment(productVersionKey(c));
  }
  private async version(c: bigint) {
    return (await this.cache?.get<number>(productVersionKey(c))) ?? 0;
  }
  private result(r: ProductWriteResult | { status: "saved" }) {
    const status = typeof r === "string" ? r : r.status;
    if (status === "saved") return;
    const e: Record<Exclude<ProductWriteResult, "saved">, [number, string]> = {
      product_missing: [404, "Product not found."],
      variant_missing: [404, "Variant not found."],
      control_missing: [404, "Product controls not found."],
      category_missing: [422, "Category not found."],
      subcategory_missing: [422, "Sub category not found."],
      brand_missing: [422, "Brand not found."],
      unit_missing: [422, "Unit type not found."],
      tax_missing: [422, "Tax not found."],
      size_missing: [422, "Size not found."],
      colour_missing: [422, "Colour not found."],
      code_duplicate: [400, "Product code already exists."],
      name_duplicate: [400, "Product full name already exists."],
      variant_code_duplicate: [400, "Variant code already exists."],
      ean_duplicate: [400, "EAN code already exists."],
      pack_duplicate: [400, "Pack size already exists."],
      priority_duplicate: [400, "Variant priority already exists."],
      kit_locked: [400, "A kit product can have only one variant."],
      kit_variant_conflict: [
        400,
        "Kit can be enabled only when the product has one variant.",
      ],
    };
    throw new ApiError(...e[status]);
  }
  private variant(
    v: z.infer<typeof variant>,
    fallbackCode: string,
  ): VariantInput {
    return {
      variantCode: v.variantCode || fallbackCode,
      eanCode: v.eanCode || null,
      packSize: v.packSize,
      sizeId: v.sizeId === null ? null : BigInt(v.sizeId),
      colourId: v.colourId === null ? null : BigInt(v.colourId),
      basicCost: v.basicCost ?? 0,
      costPrice: v.costPrice === null ? 0 : v.costPrice,
      mrp: v.mrp === null ? 0 : v.mrp,
      salePrice: v.salePrice ?? 0,
      wholeSalePrice: v.wholeSalePrice ?? 0,
      dineInPrice: v.dineInPrice === null ? 0 : v.dineInPrice,
      takeAwayPrice: v.takeAwayPrice === null ? 0 : v.takeAwayPrice,
      vipPrice: v.vipPrice,
      salonDuration: v.salonDuration ?? 0,
      priority: v.priority,
      status: v.status,
    };
  }
  private product(
    v: z.infer<typeof product>,
    imagePath: string | null,
  ): ProductInput & { taxId: bigint } {
    return {
      code: v.productCode,
      shortName: v.productShortName,
      fullName: v.productFullName,
      categoryId: BigInt(v.categoryId),
      subCategoryId: v.subCategoryId === null ? null : BigInt(v.subCategoryId),
      brandId: v.brandId === null ? null : BigInt(v.brandId),
      unitTypeId: v.unitTypeId === null ? null : BigInt(v.unitTypeId),
      hsnCode: v.hsnCode,
      taxId: BigInt(v.taxId),
      status: v.status,
      imagePath,
      dietaryType: v.dietaryType,
    };
  }
  private image(path: string | null) {
    if (!path) return null;
    return `${this.base}/${path.startsWith("uploads/") ? path : `uploads/products/${path}`}`;
  }
  async addProduct(
    a: Account,
    fields: Record<string, unknown>,
    file?: ProductImage,
  ) {
    await this.auth(a, "add");
    const pp = product.safeParse(
        json(fields.productDetails, "Product details"),
      ),
      vv = z
        .array(variant)
        .min(1)
        .max(100)
        .safeParse(json(fields.variants, "Variants")),
      cc = controls
        .omit({ productId: true })
        .extend({ kotRequired: flag.default(a.client.businessTypeId === 2 ? 1 : 0) })
        .safeParse(json(fields.productControl, "Product control"));
    if (!pp.success || !vv.success || !cc.success)
      throw new ApiError(422, "Invalid product, variant, or control details.");
    const addOns = parseAddOns(fields.addOns);
    if (file && !this.images)
      throw new ApiError(503, "Product image storage is not configured.");
    let path: string | null = null;
    try {
      if (file) path = await this.images!.save(file);
      const result = await this.s.createProduct(
        a,
        { ...this.product(pp.data, path), addOns },
        vv.data.map((v, index) =>
          this.variant(
            {
              ...v,
              eanCode: v.eanCode ?? (index === 0 ? pp.data.eanCode : null),
            },
            `${pp.data.productCode}-${index + 1}`,
          ),
        ),
        cc.data,
      );
      this.result(result);
      await this.invalidate(a.client.id);
      return typeof result === "string"
        ? null
        : {
            productId: safe(result.productId),
            productCode: result.productCode,
            variants: result.variants.map((v) => ({
              variantId: safe(v.variantId),
              variantCode: v.variantCode,
            })),
          };
    } catch (e) {
      if (path) await this.images!.remove(path).catch(() => {});
      throw e;
    }
  }
  async updateProduct(
    a: Account,
    fields: Record<string, unknown>,
    file?: ProductImage,
  ) {
    await this.auth(a, "edit");
    const p = productUpdate.safeParse(
      json(fields.productDetails, "Product details"),
    );
    if (!p.success) throw new ApiError(422, "Invalid product details.");
    const addOns = parseAddOns(fields.addOns);
    if (file && !this.images)
      throw new ApiError(503, "Product image storage is not configured.");
    let path: string | null = null;
    try {
      if (file) path = await this.images!.save(file);
      const current = await this.s.getProduct(
        a.client.id,
        BigInt(p.data.productId),
      );
      if (!current) {
        this.result("product_missing");
        return;
      }
      const r = await this.s.updateProduct(a, BigInt(p.data.productId), {
        ...this.product(p.data, path ?? current.product.imagePath),
        addOns,
      });
      this.result(r.status);
      if (path && r.oldImage && r.oldImage !== path)
        await this.images!.remove(r.oldImage).catch(() => {});
      path = null;
      await this.invalidate(a.client.id);
    } catch (e) {
      if (path) await this.images!.remove(path).catch(() => {});
      throw e;
    }
  }
  private serializeDetail(x: Awaited<ReturnType<ProductStore["getProduct"]>>) {
    if (!x) return null;
    const p = x.product;
    return {
      productDetails: {
        id: safe(p.id),
        productCode: p.code,
        productShortName: p.shortName,
        productFullName: p.fullName,
        dietaryType: p.dietaryType ?? "not_applicable",
        hsnCode: p.hsnCode,
        qoh: p.qoh,
        categoryId: safe(p.categoryId),
        categoryName: p.categoryName,
        subCategoryId: safe(p.subCategoryId),
        subCategoryName: p.subCategoryName,
        brandId: safe(p.brandId),
        brandName: p.brandName,
        unitTypeId: safe(p.unitTypeId),
        unitTypeName: p.unitTypeName,
        taxId: safe(p.taxId),
        taxName: p.taxName,
        productImage: this.image(p.imagePath),
        status: p.status,
      },
      variants: x.variants.map((v) => ({
        id: safe(v.id),
        variantCode: v.variantCode,
        eanCode: v.eanCode,
        packSize: v.packSize,
        sizeId: safe(v.sizeId),
        sizeName: v.sizeName,
        colourId: safe(v.colourId),
        colourName: v.colourName,
        basicCost: v.basicCost,
        costPrice: v.costPrice,
        mrp: v.mrp,
        salePrice: v.salePrice,
        wholeSalePrice: v.wholeSalePrice,
        dineInPrice: v.dineInPrice,
        takeAwayPrice: v.takeAwayPrice,
        vipPrice: v.vipPrice ?? null,
        salonDuration: v.salonDuration,
        priority: v.priority,
        variantQty: v.variantQty,
        status: v.status,
      })),
      addOns: p.addOns ?? [],
      productControl: {
        dineInAvailable: 1,
        takeAwayAvailable: 1,
        isCombo: 0,
        isRawMaterial: 0,
        ...x.control,
      },
    };
  }
  async preview(a: Account, input: unknown) {
    await this.auth(a, "add");
    const parsed = z
      .object({ productId: id.optional() })
      .safeParse(input ?? {});
    if (!parsed.success)
      throw new ApiError(422, "Invalid product code preview request.");
    const value = await this.s.previewCodes(
      a.client.id,
      parsed.data.productId ? BigInt(parsed.data.productId) : undefined,
    );
    if (!value) throw new ApiError(404, "Product not found.");
    return {
      productId: safe(value.productId),
      productCode: value.productCode,
      variantId: safe(value.variantId),
      variantCode: value.variantCode,
      provisional: value.provisional,
    };
  }
  async one(a: Account, input: unknown) {
    await this.auth(a, "view");
    const p = detail.safeParse(input);
    if (!p.success) throw new ApiError(422, "Invalid product ID.");
    const load = async () =>
        this.serializeDetail(
          await this.s.getProduct(a.client.id, BigInt(p.data.productId)),
        ),
      v = await this.version(a.client.id),
      data = this.cache
        ? await this.cache.getOrLoad(
            productCacheKey(a.client.id, BigInt(p.data.productId), v),
            this.ttl,
            load,
          )
        : await load();
    if (!data) throw new ApiError(404, "Product not found.");
    return data;
  }
  async many(a: Account, input: unknown) {
    await this.auth(a, "view");
    const p = list.safeParse(input);
    if (!p.success) throw new ApiError(422, "Invalid product filters.");
    const page = p.data.page ?? 1,
      f = {
        page,
        perPage: this.per,
        scanLimit: this.scan,
        ...(p.data.searchStr ? { search: p.data.searchStr } : {}),
        ...(p.data.categoryId === null
          ? {}
          : { categoryId: BigInt(p.data.categoryId) }),
        ...(p.data.subCategoryId === null
          ? {}
          : { subCategoryId: BigInt(p.data.subCategoryId) }),
        ...(p.data.brandId === null ? {} : { brandId: BigInt(p.data.brandId) }),
        ...(p.data.sizeId === null ? {} : { sizeId: BigInt(p.data.sizeId) }),
        ...(p.data.colourId === null
          ? {}
          : { colourId: BigInt(p.data.colourId) }),
        ...(p.data.taxId === null ? {} : { taxId: BigInt(p.data.taxId) }),
        ...(p.data.status === null ? {} : { status: p.data.status }),
      },
      load = async () => {
        const r = await this.s.listProducts(a.client.id, f);
        if (r.truncated)
          throw new ApiError(
            422,
            `Product filter exceeds the ${this.scan} row scan limit. Refine the filters.`,
          );
        return {
          products: r.rows.map((x) => ({
            ...x,
            productId: safe(x.productId),
            categoryId: safe(x.categoryId),
            subCategoryId: safe(x.subCategoryId),
            brandId: safe(x.brandId),
            taxId: safe(x.taxId),
            variantId: safe(x.variantId),
            sizeId: safe(x.sizeId),
            colourId: safe(x.colourId),
            productImage: this.image(x.productImage),
          })),
          pagination: {
            currentPage: page,
            lastPage: Math.max(1, Math.ceil(r.total / this.per)),
            perPage: this.per,
            totalRecords: r.total,
          },
        };
      },
      v = await this.version(a.client.id),
      key = productListCacheKey(
        a.client.id,
        createHash("sha256").update(JSON.stringify(p.data)).digest("hex"),
        v,
      );
    return this.cache ? this.cache.getOrLoad(key, this.ttl, load) : load();
  }
  async addVariant(a: Account, i: unknown) {
    await this.auth(a, "add");
    const p = addVariantSchema.safeParse(i);
    if (!p.success) throw new ApiError(422, "Invalid variant details.");
    const result = await this.s.createVariant(
      a,
      BigInt(p.data.productId),
      this.variant(p.data, `VAR-${p.data.productId}-${p.data.priority}`),
    );
    this.result(result);
    await this.invalidate(a.client.id);
    return typeof result === "string"
      ? null
      : { variantId: safe(result.variantId), variantCode: result.variantCode };
  }
  async updateVariant(a: Account, i: unknown) {
    await this.auth(a, "edit");
    const p = updateVariantSchema.safeParse(i);
    if (!p.success) throw new ApiError(422, "Invalid variant details.");
    this.result(
      await this.s.updateVariant(
        a,
        BigInt(p.data.variantId),
        this.variant(p.data, `VAR-${p.data.variantId}`),
      ),
    );
    await this.invalidate(a.client.id);
  }
  async updateControls(a: Account, i: unknown) {
    await this.auth(a, "edit");
    const p = controls.safeParse(i);
    if (!p.success) throw new ApiError(422, "Invalid product controls.");
    const { productId, ...v } = p.data;
    this.result(
      await this.s.updateControls(a, BigInt(productId), v as ControlInput),
    );
    await this.invalidate(a.client.id);
  }
  async sampleFile(a: Account) {
    await this.auth(a, "view");
    const url = await this.sample.url();
    if (!url) throw new ApiError(404, "Sample file not found.");
    return { fileName: "sample_product.csv", fileUrl: url };
  }
  async bulk(a: Account, file?: ProductImportFile) {
    await this.auth(a, "add");
    if (!file) throw new ApiError(400, "CSV file is required.");
    if (!file.originalName.toLowerCase().endsWith(".csv"))
      throw new ApiError(400, "Only CSV files are allowed.");
    if (!this.importer)
      throw new ApiError(503, "Product import is not configured.");
    let csv: string[][];
    try {
      csv = parseCsv(file.buffer, this.importLimit);
    } catch (e) {
      throw new ApiError(
        400,
        e instanceof Error ? e.message : "Invalid CSV file.",
      );
    }
    if (csv.length <= 1) throw new ApiError(400, "CSV file is empty.");
    if (
      csv[0]!.map((x) => x.trim()).join("\u0000") !==
      PRODUCT_CSV_HEADER.join("\u0000")
    )
      throw new ApiError(400, "Invalid CSV Header.");
    const errors: { row: number; message: string }[] = [],
      rows: ProductImportRow[] = [];
    for (let i = 1; i < csv.length; i++) {
      const values = csv[i]!.map((x) => x.trim()),
        row = i + 1;
      if (values.length !== PRODUCT_CSV_HEADER.length) {
        errors.push({ row, message: "Invalid column count." });
        continue;
      }
      const required: [number, string][] = [
          [0, "Product Code"],
          [1, "Product Short Name"],
          [2, "Product Full Name"],
          [4, "Category Code"],
          [7, "Unit Type Code"],
          [9, "Tax Code"],
          [10, "Pack Size"],
        ],
        missing = required.find(([n]) => !values[n]);
      if (missing) {
        errors.push({ row, message: `${missing[1]} is required.` });
        continue;
      }
      if (
        values[0]!.length > 255 ||
        values[1]!.length > 255 ||
        values[2]!.length > 255 ||
        values[3]!.length > 255 ||
        values[10]!.length > 255 ||
        ![4, 5, 6, 7, 9, 11, 12].every((n) => values[n]!.length <= 100)
      ) {
        errors.push({
          row,
          message: "One or more values exceed the allowed length.",
        });
        continue;
      }
      if (!/^\d{2,8}$/.test(values[8]!)) {
        errors.push({ row, message: "HSN Code must contain 2 to 8 digits." });
        continue;
      }
      const nums: number[] = [];
      let invalid = "";
      for (const [n, label, integer] of [
        [13, "Basic Cost", false],
        [14, "Cost Price", false],
        [15, "MRP", false],
        [16, "Sale Price", false],
        [17, "Whole Sale Price", false],
        [18, "Dine In Price", false],
        [19, "Take Away Price", false],
        [20, "Salon Duration", true],
      ] as const) {
        const raw = values[n]!,
          v = raw === "" ? 0 : Number(raw);
        if (!Number.isFinite(v) || v < 0 || (integer && !Number.isInteger(v))) {
          invalid = `${label} must be a non-negative ${integer ? "integer" : "number"}.`;
          break;
        }
        nums.push(v);
      }
      if (invalid) {
        errors.push({ row, message: invalid });
        continue;
      }
      rows.push({
        row,
        productCode: values[0]!,
        productShortName: values[1]!,
        productFullName: values[2]!,
        variantCode: `${values[0]}-${values[10]}`.replace(
          /[^A-Za-z0-9_-]/g,
          "",
        ),
        eanCode: values[3] || null,
        categoryCode: values[4]!,
        subCategoryCode: values[5] || null,
        brandCode: values[6] || null,
        unitTypeCode: values[7]!,
        hsnCode: values[8]!,
        taxCode: values[9]!,
        packSize: values[10]!,
        sizeCode: values[11] || null,
        colourCode: values[12] || null,
        basicCost: nums[0]!,
        costPrice: nums[1]!,
        mrp: nums[2]!,
        salePrice: nums[3]!,
        wholeSalePrice: nums[4]!,
        dineInPrice: nums[5]!,
        takeAwayPrice: nums[6]!,
        salonDuration: nums[7]!,
      });
    }
    const result = await this.importer.importProducts(a, rows);
    if (result.productsInserted || result.variantsInserted)
      await this.invalidate(a.client.id);
    return {
      totalRows: csv.length - 1,
      productsInserted: result.productsInserted,
      variantsInserted: result.variantsInserted,
      variantsSkipped: result.variantsSkipped,
      errors: [...errors, ...result.errors].sort((x, y) => x.row - y.row),
    };
  }
}
