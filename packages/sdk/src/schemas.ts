import { z } from "zod"
import { carrierIdSchema } from "./carriers"
import { SHIPPING_COUNTRIES } from "./countries"

export const currencySchema = z.enum(["TND", "EUR"])
export type Currency = z.infer<typeof currencySchema>
export const localeSchema = z.enum(["fr", "en", "ar"])
export type Locale = z.infer<typeof localeSchema>

export const localizedSchema = z.object({ fr: z.string(), en: z.string().optional(), ar: z.string().optional() })
export const localizedInput = (max = 200) =>
  z.object({
    fr: z.string().trim().min(1, "French is required").max(max),
    en: z.string().trim().max(max).optional(),
    ar: z.string().trim().max(max).optional(),
  })

export const productStatusSchema = z.enum(["draft", "published", "archived"])
export const orderStatusSchema = z.enum(["pending_payment", "paid", "fulfilled", "cancelled", "refunded"])
export const paymentMethodSchema = z.enum(["online", "cod", "transfer", "payoneer"])
export type PaymentMethod = z.infer<typeof paymentMethodSchema>

/** Methods the owner settles by hand: no gateway is called when the order is placed. */
export const OFFLINE_METHODS = ["cod", "transfer", "payoneer"] as const satisfies readonly PaymentMethod[]

export function isOfflineMethod(method: string): boolean {
  return (OFFLINE_METHODS as readonly string[]).includes(method)
}

export const paymentMethodFlagsSchema = z.object({
  online: z.boolean(),
  cod: z.boolean(),
  transfer: z.boolean(),
  payoneer: z.boolean().default(false),
})
export type PaymentMethodFlags = z.infer<typeof paymentMethodFlagsSchema>

/** Only payoneer.com links are ever shown to a customer as a pay button. */
export function isPayoneerUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === "https:" && (url.hostname === "payoneer.com" || url.hostname.endsWith(".payoneer.com"))
  } catch {
    return false
  }
}

export const payoneerSettingsSchema = z.object({
  mode: z.enum(["per_order", "static"]).default("per_order"),
  staticLink: z.url().max(500).refine(isPayoneerUrl, "Lien Payoneer invalide").nullable().default(null),
  receiverEmail: z.email().nullable().default(null),
  note: localizedSchema.nullable().default(null),
})
export type PayoneerSettings = z.infer<typeof payoneerSettingsSchema>
export const DEFAULT_PAYONEER: PayoneerSettings = {
  mode: "per_order",
  staticLink: null,
  receiverEmail: null,
  note: null,
}

/** Days an unpaid offline order keeps its pieces, per method; `null` = never expires. */
export const holdSettingsSchema = z.object({
  transferDays: z.number().int().min(1).max(60).nullable().default(7),
  codDays: z.number().int().min(1).max(60).nullable().default(null),
  payoneerDays: z.number().int().min(1).max(60).nullable().default(7),
  warnDays: z.number().int().min(0).max(14).default(2),
})
export type HoldSettings = z.infer<typeof holdSettingsSchema>
export const DEFAULT_HOLDS: HoldSettings = { transferDays: 7, codDays: null, payoneerDays: 7, warnDays: 2 }

export const paymentSettingsSchema = z.object({
  methods: paymentMethodFlagsSchema.default({ online: false, cod: true, transfer: true, payoneer: false }),
  payoneer: payoneerSettingsSchema.default(DEFAULT_PAYONEER),
  holds: holdSettingsSchema.default(DEFAULT_HOLDS),
})
export type PaymentSettings = z.infer<typeof paymentSettingsSchema>

/** Days an unpaid order of this method may wait before it is released, or null when it never is. */
export function holdDays(paymentMethod: string, holds: HoldSettings): number | null {
  if (paymentMethod === "transfer") return holds.transferDays
  if (paymentMethod === "cod") return holds.codDays
  if (paymentMethod === "payoneer") return holds.payoneerDays
  return null
}

/** When an unpaid offline order is released; null for card orders (45 min hold) or a method set to never. */
export function holdExpiresAt(order: { paymentMethod: string; createdAt: Date }, holds: HoldSettings): Date | null {
  const days = holdDays(order.paymentMethod, holds)
  return days === null ? null : new Date(order.createdAt.getTime() + days * 864e5)
}

/** True when the release is at most `warnDays` away. */
export function holdExpiresSoon(expiresAt: Date, now: Date, holds: HoldSettings): boolean {
  return expiresAt.getTime() - now.getTime() <= holds.warnDays * 864e5
}

/**
 * Methods offered at checkout, in display order. Settings only switch methods off: cod stays Tunisia + TND,
 * transfer stays abroad, and card needs a gateway that may take real money here.
 */
export function paymentMethodsFor(
  order: { country: string; currency: Currency },
  methods: PaymentMethodFlags,
  gatewayReady: boolean,
): PaymentMethod[] {
  const list: PaymentMethod[] = []
  if (methods.online && gatewayReady) list.push("online")
  if (methods.cod && order.country === "TN" && order.currency === "TND") list.push("cod")
  if (methods.transfer && order.country !== "TN") list.push("transfer")
  if (methods.payoneer && order.country !== "TN" && order.currency === "EUR") list.push("payoneer")
  return list
}

/** French message when a save would leave Tunisia (TND) or abroad (EUR) without any way to pay. */
export function validatePaymentSettings(
  settings: Pick<PaymentSettings, "methods"> & { payoneer?: PayoneerSettings },
  gatewayReady: boolean,
): string | null {
  if (settings.methods.payoneer && settings.payoneer?.mode === "static" && !settings.payoneer.staticLink)
    return "Ajoutez le lien Payoneer à afficher aux clients."
  if (paymentMethodsFor({ country: "TN", currency: "TND" }, settings.methods, gatewayReady).length === 0)
    return "Au moins un moyen de paiement doit rester actif pour la Tunisie."
  if (paymentMethodsFor({ country: "FR", currency: "EUR" }, settings.methods, gatewayReady).length === 0)
    return "Au moins un moyen de paiement doit rester actif pour l'étranger."
  return null
}
export const requestStatusSchema = z.enum(["new", "contacted", "done", "declined"])

export const loginSchema = z.object({ email: z.email(), password: z.string().min(1).max(200) })

/** Same ceiling as the login field, so a new password can always be typed back in. */
export const PASSWORD_MIN_LENGTH = 12
export const PASSWORD_MAX_LENGTH = 200

export const changePasswordSchema = z
  .object({
    currentPassword: z.string().min(1).max(PASSWORD_MAX_LENGTH),
    newPassword: z.string().min(PASSWORD_MIN_LENGTH).max(PASSWORD_MAX_LENGTH),
  })
  .refine((v) => v.newPassword !== v.currentPassword, { path: ["newPassword"], message: "Same password." })

/** Both prices live on the product, so every price is a pair. */
export const pricesSchema = z.object({ TND: z.number().int().nonnegative(), EUR: z.number().int().nonnegative() })

export const categorySchema = z.object({
  id: z.string(),
  slug: z.string(),
  name: localizedSchema,
  description: localizedSchema.nullable(),
  /** The picture's src: the linked library photo, else the legacy string. */
  image: z.string().nullable(),
  imageMediaId: z.string().nullable(),
  /** The library photo's own alt text. */
  imageAlt: localizedSchema.nullable(),
  visible: z.boolean(),
  position: z.number().int(),
  productCount: z.number().int(),
})

export const PRODUCT_MAX_IMAGES = 12

export const productImageSchema = z.object({
  id: z.string(),
  mediaId: z.string().nullable(),
  image: z.string(),
  /** The photo's own text, else the library's. Null when neither is written. */
  alt: localizedSchema.nullable(),
  /** Only the owner's override, so the editor can show the library text as a placeholder. */
  altOverride: localizedSchema.nullable(),
  isMain: z.boolean(),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
})
export type ProductImage = z.infer<typeof productImageSchema>

export const productVariantSchema = z.object({
  id: z.string(),
  label: localizedSchema,
  prices: pricesSchema,
  stock: z.number().int(),
})
export type ProductVariant = z.infer<typeof productVariantSchema>

export const productSchema = z.object({
  id: z.string(),
  ref: z.string(),
  slug: z.string(),
  category: z.object({ id: z.string(), slug: z.string(), name: localizedSchema }),
  title: localizedSchema,
  description: localizedSchema.nullable(),
  material: localizedSchema.nullable(),
  technique: localizedSchema.nullable(),
  dimensions: z.string().nullable(),
  /** Packed size and weight, used by the shipping estimate. */
  weightGrams: z.number().int(),
  lengthCm: z.number().int(),
  widthCm: z.number().int(),
  heightCm: z.number().int(),
  /** With variants: the lowest variant price ("from") and the total stock of all variants. */
  prices: pricesSchema,
  stock: z.number().int(),
  unique: z.boolean(),
  quoteOnly: z.boolean(),
  featured: z.boolean(),
  status: productStatusSchema,
  images: z.array(productImageSchema),
  variants: z.array(productVariantSchema),
})
export type Product = z.infer<typeof productSchema>
export type Category = z.infer<typeof categorySchema>

export const productQuerySchema = z.object({
  category: z.string().optional(),
  q: z.string().trim().max(80).optional(),
  sort: z.enum(["featured", "price-asc", "price-desc", "newest"]).default("featured"),
  currency: currencySchema.default("TND"),
  featured: z.boolean().optional(),
  limit: z.number().int().min(1).max(100).default(60),
})

export const locationSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: localizedSchema.nullable(),
  address: z.string(),
  city: z.string(),
  country: z.string(),
  phone: z.string().nullable(),
  hours: localizedSchema.nullable(),
  mapUrl: z.string().nullable(),
  image: z.string().nullable(),
  imageMediaId: z.string().nullable(),
  imageAlt: localizedSchema.nullable(),
  visible: z.boolean(),
  position: z.number().int(),
})

export type Location = z.infer<typeof locationSchema>

export const shippingZoneSchema = z.object({
  id: z.string().min(1).max(30),
  name: z.string().trim().min(1).max(60),
  /** ISO country codes, or "*" for every other country. */
  countries: z.array(z.string().min(1).max(2)).min(1),
  /** Kilos covered by `base`. */
  baseKg: z.number().positive().max(100),
  base: pricesSchema,
  /** Added per extra started kilo. */
  extraPerKg: pricesSchema,
  handling: pricesSchema,
  /** Carrier fuel surcharge on base + extra kilos, e.g. 12 for DHL Express, 0 for a domestic courier. */
  fuelPct: z.number().min(0).max(100),
  /** Cart subtotal from which delivery is free in this zone, per currency. null = never free. */
  freeOver: pricesSchema.nullable().default(null),
})

export const shippingRatesSchema = z.object({
  zones: z.array(shippingZoneSchema).min(1).max(12),
  volumetricDivisor: z.number().int().min(1000).max(10000),
  packagingPct: z.number().min(0).max(200),
  packagingGrams: z.number().int().min(0).max(5000),
  maxKg: z.number().positive().max(200),
  maxSideCm: z.number().positive().max(400),
})
export type ShippingRates = z.infer<typeof shippingRatesSchema>

export const bankDetailsSchema = z.object({
  holder: z.string().trim().max(120),
  bank: z.string().trim().max(120),
  iban: z.string().trim().max(60),
  bic: z.string().trim().max(20),
  rib: z.string().trim().max(30),
  /** The bank's postal address, only on the euro account. */
  address: z.string().trim().max(300).optional(),
})
export type BankDetails = z.infer<typeof bankDetailsSchema>

export const usdAccountTypeSchema = z.enum(["checking", "savings"])
export type UsdAccountType = z.infer<typeof usdAccountTypeSchema>

export const usdBankDetailsSchema = z.object({
  holder: z.string().trim().max(120),
  bank: z.string().trim().max(120),
  account: z.string().trim().max(17),
  routing: z.string().trim().max(9),
  swift: z.string().trim().max(11),
  accountType: usdAccountTypeSchema,
  address: z.string().trim().max(300),
})
export type UsdBankDetails = z.infer<typeof usdBankDetailsSchema>

/** What the old settings stored while the account was not filled in; it never counts as a real account. */
export const UNFILLED_BANK_TEXT = "À compléter"

export const shopProfileSchema = z.object({
  legalName: z.string().nullable(),
  displayName: z.string().nullable(),
  legalForm: z.string().nullable(),
  taxId: z.string().nullable(),
  registryNumber: z.string().nullable(),
  address: z.string().nullable(),
  postalCode: z.string().nullable(),
  city: z.string().nullable(),
  country: z.string(),
  phones: z.array(z.string()),
  email: z.string().nullable(),
  notifyEmail: z.string().nullable(),
  bankHolder: z.string().nullable(),
  bankName: z.string().nullable(),
  bankRib: z.string().nullable(),
  bankIban: z.string().nullable(),
  bankBic: z.string().nullable(),
  bankEurHolder: z.string().nullable(),
  bankEurName: z.string().nullable(),
  bankEurIban: z.string().nullable(),
  bankEurBic: z.string().nullable(),
  bankEurAddress: z.string().nullable(),
  bankUsdHolder: z.string().nullable(),
  bankUsdName: z.string().nullable(),
  bankUsdAccount: z.string().nullable(),
  bankUsdRouting: z.string().nullable(),
  bankUsdSwift: z.string().nullable(),
  bankUsdAccountType: usdAccountTypeSchema.nullable(),
  bankUsdAddress: z.string().nullable(),
  invoiceNote: localizedSchema.nullable(),
  shippingConfirmedAt: z.string().nullable(),
  skippedSteps: z.array(z.string()),
  onboardedAt: z.string().nullable(),
  updatedAt: z.string(),
})
export type ShopProfile = z.infer<typeof shopProfileSchema>

const compact = (s: string) => s.replace(/\s+/g, "")
const profileText = (max: number) => z.string().trim().max(max).nullable().optional()
const profileCode = (pattern: RegExp, upper = false) =>
  z
    .string()
    .transform((s) => (upper ? compact(s).toUpperCase() : compact(s)))
    .pipe(z.string().regex(pattern))
    .nullable()
    .optional()

/** ISO 13616 check: move the first four characters to the end, letters become 10..35, the number mod 97 must be 1. */
export function ibanChecksumOk(iban: string): boolean {
  const moved = iban.slice(4) + iban.slice(0, 4)
  let remainder = 0
  for (const char of moved) {
    const digits = String(Number.parseInt(char, 36))
    for (const digit of digits) remainder = (remainder * 10 + Number(digit)) % 97
  }
  return remainder === 1
}

/** ABA routing number check: weights 3, 7, 1 repeated over the 9 digits, the sum is a multiple of 10. */
export function abaChecksumOk(routing: string): boolean {
  const sum = [...routing].reduce((total, digit, i) => total + Number(digit) * [3, 7, 1][i % 3]!, 0)
  return /^\d{9}$/.test(routing) && sum % 10 === 0
}

/** Editable fields only, each optional so the onboarding can save one step at a time. */
/** ISO 13616 lengths of the countries the shop deals with; other country codes only get the checksum. */
const IBAN_LENGTHS: Record<string, number> = {
  AT: 20,
  BE: 16,
  CH: 21,
  DE: 22,
  ES: 24,
  FR: 27,
  GB: 22,
  IE: 22,
  IT: 27,
  LU: 20,
  NL: 18,
  PT: 25,
  TN: 24,
}
const ibanLengthOk = (iban: string): boolean => {
  const expected = IBAN_LENGTHS[iban.slice(0, 2)]
  return expected === undefined || iban.length === expected
}

const profileIban = z
  .string()
  .transform((value) => compact(value).toUpperCase())
  .pipe(
    z
      .string()
      .regex(/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/)
      .refine(ibanLengthOk)
      .refine(ibanChecksumOk),
  )
  .nullable()
  .optional()
const BIC_PATTERN = /^[A-Z0-9]{4}[A-Z]{2}[A-Z0-9]{2}([A-Z0-9]{3})?$/

export const shopProfileInputSchema = z
  .object({
    legalName: profileText(120),
    displayName: profileText(120),
    legalForm: profileText(120),
    taxId: profileText(40),
    registryNumber: profileText(40),
    address: profileText(300),
    postalCode: profileText(20),
    city: profileText(120),
    country: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z]{2}$/)
      .optional(),
    phones: z.array(z.string().trim().min(6).max(30)).max(4).optional(),
    email: z.email().max(200).nullable().optional(),
    notifyEmail: z.email().max(200).nullable().optional(),
    bankHolder: profileText(120),
    bankName: profileText(120),
    bankRib: profileCode(/^\d{20}$/),
    bankIban: profileIban,
    bankBic: profileCode(BIC_PATTERN, true),
    bankEurHolder: profileText(120),
    bankEurName: profileText(120),
    bankEurIban: profileIban,
    bankEurBic: profileCode(BIC_PATTERN, true),
    bankEurAddress: profileText(300),
    bankUsdHolder: profileText(120),
    bankUsdName: profileText(120),
    bankUsdAccount: profileCode(/^\d{1,17}$/),
    bankUsdRouting: z.string().transform(compact).pipe(z.string().refine(abaChecksumOk)).nullable().optional(),
    bankUsdSwift: profileCode(BIC_PATTERN, true),
    bankUsdAccountType: usdAccountTypeSchema.nullable().optional(),
    bankUsdAddress: profileText(300),
    invoiceNote: localizedSchema.nullable().optional(),
  })
  .superRefine((input, ctx) => {
    const eur = [input.bankEurHolder, input.bankEurName, input.bankEurIban, input.bankEurBic]
    if (eur.some((v) => v) && eur.some((v) => v === null || v === "")) {
      ctx.addIssue({
        code: "custom",
        path: ["bankEurIban"],
        message: "Complétez le titulaire, la banque, l'IBAN et le BIC du compte en euros, ou videz-les.",
      })
    }
    const usd = [
      input.bankUsdHolder,
      input.bankUsdName,
      input.bankUsdAccount,
      input.bankUsdRouting,
      input.bankUsdSwift,
      input.bankUsdAccountType,
    ]
    if (usd.some((v) => v) && usd.some((v) => v === null || v === "")) {
      ctx.addIssue({
        code: "custom",
        path: ["bankUsd"],
        message: "Complétez tous les champs du compte en dollars (l'adresse est facultative), ou videz-les.",
      })
    }
  })
export type ShopProfileInput = z.infer<typeof shopProfileInputSchema>

/**
 * What the storefront may read. The matricule fiscal is public (legal notice); registry number,
 * notification email, bank account and onboarding state never are.
 */
export const publicShopProfileSchema = shopProfileSchema.pick({
  displayName: true,
  legalName: true,
  legalForm: true,
  taxId: true,
  address: true,
  postalCode: true,
  city: true,
  country: true,
  phones: true,
  email: true,
})
export type PublicShopProfile = z.infer<typeof publicShopProfileSchema>

type ProfileBank = Pick<ShopProfile, "bankHolder" | "bankName" | "bankIban" | "bankRib" | "bankBic">

/** The account to show customers, or null while it is incomplete or still the old placeholder. */
export function bankFromProfile(profile: ProfileBank): BankDetails | null {
  const text = (v: string | null) => v?.trim() ?? ""
  const holder = text(profile.bankHolder)
  const bank = text(profile.bankName)
  const iban = text(profile.bankIban)
  const rib = text(profile.bankRib)
  const bic = text(profile.bankBic)
  if ([holder, bank, iban, rib, bic].includes(UNFILLED_BANK_TEXT)) return null
  if (!holder || !bank || !(iban || rib)) return null
  return { holder, bank, iban, rib, bic }
}

type ProfileEurBank = Pick<
  ShopProfile,
  "bankEurHolder" | "bankEurName" | "bankEurIban" | "bankEurBic" | "bankEurAddress"
>

/** The optional euro account, or null until holder, bank, IBAN and BIC are all filled in. */
export function eurBankFromProfile(profile: ProfileEurBank): BankDetails | null {
  const text = (v: string | null) => v?.trim() ?? ""
  const holder = text(profile.bankEurHolder)
  const bank = text(profile.bankEurName)
  const iban = text(profile.bankEurIban)
  const bic = text(profile.bankEurBic)
  if (!holder || !bank || !iban || !bic) return null
  return { holder, bank, iban, bic, rib: "", address: text(profile.bankEurAddress) }
}

/**
 * The account a transfer order pays into: the euro account for euro orders, the main (dinar) account otherwise.
 * A euro order with no euro account keeps the main account, as before the euro account existed.
 */
export function bankForCurrency(profile: ProfileBank & ProfileEurBank, currency: string): BankDetails | null {
  return (currency === "EUR" ? eurBankFromProfile(profile) : null) ?? bankFromProfile(profile)
}

type ProfileUsdBank = Pick<
  ShopProfile,
  | "bankUsdHolder"
  | "bankUsdName"
  | "bankUsdAccount"
  | "bankUsdRouting"
  | "bankUsdSwift"
  | "bankUsdAccountType"
  | "bankUsdAddress"
>

/** The optional US account, or null until everything but the address is filled in. */
export function usdBankFromProfile(profile: ProfileUsdBank): UsdBankDetails | null {
  const text = (v: string | null) => v?.trim() ?? ""
  const holder = text(profile.bankUsdHolder)
  const bank = text(profile.bankUsdName)
  const account = text(profile.bankUsdAccount)
  const routing = text(profile.bankUsdRouting)
  const swift = text(profile.bankUsdSwift)
  const accountType = profile.bankUsdAccountType
  if (!holder || !bank || !account || !routing || !swift || !accountType) return null
  return { holder, bank, account, routing, swift, accountType, address: text(profile.bankUsdAddress) }
}

/**
 * The US account offered beside `bankForCurrency` on euro orders. Never on dinar orders, and never on its own:
 * without a main or euro account there is nothing to put it beside.
 */
export function usdBankForCurrency(
  profile: ProfileBank & ProfileEurBank & ProfileUsdBank,
  currency: string,
): UsdBankDetails | null {
  return currency === "EUR" && bankForCurrency(profile, currency) ? usdBankFromProfile(profile) : null
}

export const SETUP_REQUIRED_STEPS = ["owner", "profile", "bank", "shipping"] as const
export const SETUP_OPTIONAL_STEPS = ["aramex", "payoneer", "groq", "emailDomain"] as const
export const setupStepIdSchema = z.enum([...SETUP_REQUIRED_STEPS, ...SETUP_OPTIONAL_STEPS])
export type SetupStepId = z.infer<typeof setupStepIdSchema>
export type OptionalSetupStepId = (typeof SETUP_OPTIONAL_STEPS)[number]

export const setupStepSchema = z.object({
  id: setupStepIdSchema,
  required: z.boolean(),
  done: z.boolean(),
  skipped: z.boolean(),
  /** Field names still empty, for the UI hint. */
  missing: z.array(z.string()),
})
export type SetupStep = z.infer<typeof setupStepSchema>

export const setupStatusSchema = z.object({
  steps: z.array(setupStepSchema),
  requiredDone: z.boolean(),
  onboarded: z.boolean(),
  /** Required steps not done plus optional ones neither done nor skipped: the badge number. */
  remaining: z.number().int(),
  total: z.number().int(),
  done: z.number().int(),
})
export type SetupStatus = z.infer<typeof setupStatusSchema>

export const studioSettingsSchema = z.object({
  /** Owned by shop_profile: the dashboard form still sends it and the update copies it into the profile. */
  contactEmail: z.string().optional(),
  /** Owned by shop_profile: the dashboard form still sends it and the update copies it into the profile. */
  phones: z.array(z.string()).optional(),
  whatsapp: z.string().nullable(),
  instagram: z.string().nullable(),
  shippingRates: shippingRatesSchema,
  /** Shown at checkout, e.g. "Pièces uniques expédiées sous 7 jours". */
  shippingNote: localizedSchema.nullable(),
})
export type StudioSettings = z.infer<typeof studioSettingsSchema>

/** What the storefront may read: contact from the shop profile, no bank account, plus the payment methods in effect (after the gateway check). */
export const publicSettingsSchema = studioSettingsSchema.omit({ contactEmail: true, phones: true }).extend({
  contactEmail: z.string(),
  phones: z.array(z.string()),
  onlinePayments: z.boolean(),
  paymentMethods: paymentMethodFlagsSchema,
  profile: publicShopProfileSchema,
})
export type PublicSettings = z.infer<typeof publicSettingsSchema>

export const cartItemSchema = z.object({
  productId: z.string(),
  variantId: z.string().optional(),
  quantity: z.number().int().min(1).max(20),
})

export const orderInputSchema = z.object({
  items: z.array(cartItemSchema).min(1).max(30),
  currency: currencySchema,
  locale: localeSchema.default("fr"),
  /** Defaults to the first method available for the country. */
  paymentMethod: paymentMethodSchema.optional(),
  customerName: z.string().trim().min(2).max(120),
  email: z.email().max(200),
  phone: z.string().trim().min(6).max(30),
  /** ISO country code from SHIPPING_COUNTRIES. */
  country: z.enum(SHIPPING_COUNTRIES),
  city: z.string().trim().min(1).max(80),
  address: z.string().trim().min(3).max(300),
  postalCode: z.string().trim().max(20).optional(),
  note: z.string().trim().max(500).optional(),
  /** The delivery price the customer saw. A different price is refused so nobody pays more than they were shown. */
  expectedShippingMinor: z.number().int().min(0).optional(),
})
export type OrderInput = z.infer<typeof orderInputSchema>

export const orderItemSchema = z.object({
  ref: z.string(),
  title: z.string(),
  unitMinor: z.number().int(),
  quantity: z.number().int(),
})

export const orderShippingSchema = z.object({
  carrier: carrierIdSchema,
  carrierName: z.string().nullable(),
  trackingNumber: z.string().nullable(),
  trackingUrl: z.string().nullable(),
  /** Null on orders shipped before tracking existed: show no date. */
  shippedAt: z.string().nullable(),
  /** The parcel's own status (a `ShipmentStatus`), only for Aramex parcels: the page picks its own words for it. */
  parcelStatus: z.string().nullable(),
  /** When that status was last reported by the carrier. Never the carrier's own text. */
  parcelStatusAt: z.string().nullable(),
})

export const orderSchema = z.object({
  number: z.string(),
  status: orderStatusSchema,
  paymentMethod: paymentMethodSchema,
  currency: currencySchema,
  subtotalMinor: z.number().int(),
  shippingMinor: z.number().int(),
  totalMinor: z.number().int(),
  items: z.array(orderItemSchema),
  createdAt: z.string(),
  paidAt: z.string().nullable(),
})

/** What the customer sees on their order page: the bank account only while a transfer is still expected. */
export const publicOrderSchema = orderSchema.extend({
  bank: bankDetailsSchema.nullable(),
  /** The US account beside `bank`, euro orders only. */
  bankUsd: usdBankDetailsSchema.nullable(),
  /** Only once the order is shipped. */
  shipping: orderShippingSchema.nullable(),
  /** ISO instant an unpaid transfer or cash order is released, null when it never is. */
  payBefore: z.string().nullable(),
  /** Only while a Payoneer order is still unpaid. */
  payoneer: z
    .object({
      link: z.string().nullable(),
      receiverEmail: z.string().nullable(),
      note: z.string().nullable(),
      waitingForLink: z.boolean(),
    })
    .nullable(),
})

export const manualPaymentMethodSchema = z.enum(["transfer", "payoneer", "cash", "other"])
export type ManualPaymentMethod = z.infer<typeof manualPaymentMethodSchema>

export const orderAuditSchema = z.object({
  id: z.string(),
  action: z.string(),
  fromStatus: orderStatusSchema,
  toStatus: orderStatusSchema,
  method: z.string().nullable(),
  reference: z.string().nullable(),
  note: z.string().nullable(),
  adminName: z.string().nullable(),
  createdAt: z.string(),
})

export const shipmentStatusSchema = z.enum([
  "created",
  "picked_up",
  "in_transit",
  "out_for_delivery",
  "delivered",
  "exception",
  "returned",
  "on_hold",
  "cancelled",
])

/** Orders list filter on the latest parcel: on its way, delivered, or in trouble. */
export const shipmentFilterSchema = z.enum(["open", "delivered", "problem"])
export type ShipmentFilter = z.infer<typeof shipmentFilterSchema>
export const SHIPMENT_FILTER_STATUSES: Record<ShipmentFilter, z.infer<typeof shipmentStatusSchema>[]> = {
  open: ["created", "picked_up", "in_transit", "out_for_delivery", "on_hold"],
  delivered: ["delivered"],
  problem: ["exception", "returned"],
}

export const adminOrderSchema = orderSchema.extend({
  id: z.string(),
  /** ISO instant the unpaid order is released; null when paid, cancelled or never released. */
  holdExpiresAt: z.string().nullable(),
  /** The release is within the owner's warning window. */
  holdWarning: z.boolean(),
  customerName: z.string(),
  email: z.string(),
  phone: z.string(),
  country: z.string(),
  city: z.string(),
  address: z.string(),
  postalCode: z.string().nullable(),
  note: z.string().nullable(),
  locale: z.string(),
  paymentProvider: z.string().nullable(),
  /** The gateway reference of a card order; null for the other methods. */
  paymentRef: z.string().nullable(),
  /** Payoneer orders: the link the owner sent, and when. */
  paymentLink: z.string().nullable(),
  paymentLinkSetAt: z.string().nullable(),
  /** Reference typed by the owner when he confirmed a manual payment (latest audit row). */
  paymentReference: z.string().nullable(),
  shipping: orderShippingSchema.nullable(),
  /** Status of the newest carrier parcel; null when the order has none. */
  shipmentStatus: shipmentStatusSchema.nullable(),
})

/** Dates are studio days (Africa/Tunis), `YYYY-MM-DD`, both ends included. Filters on the payment date, like the overview. */
export const orderExportInputSchema = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  currency: currencySchema,
  status: z.enum(["paid", "fulfilled"]).optional(),
})

export const checkoutSchema = z.object({ number: z.string(), token: z.string(), payUrl: z.string() })

export const customRequestInputSchema = z.object({
  name: z.string().trim().min(2).max(120),
  email: z.email().max(200),
  phone: z.string().trim().max(30).optional(),
  country: z.string().trim().max(80).optional(),
  description: z.string().trim().min(10).max(3000),
  dimensions: z.string().trim().max(200).optional(),
  budget: z.string().trim().max(100).optional(),
  references: z.string().trim().max(1000).optional(),
  /** `s3:` keys returned by `requests.uploadUrl`, after the browser uploaded them. */
  images: z.array(z.string().max(300)).max(3).default([]),
  locale: localeSchema.default("fr"),
})

export const REQUEST_IMAGE_TYPES = ["image/webp"] as const
/** Long side of a customer photo: the storefront shrinks to it and the api refuses anything larger. */
export const REQUEST_IMAGE_MAX_SIDE = 1600
export const REQUEST_IMAGE_MAX_BYTES = 2 * 1024 * 1024
export const requestUploadInputSchema = z.object({
  contentType: z.enum(REQUEST_IMAGE_TYPES),
  size: z.number().int().min(1).max(REQUEST_IMAGE_MAX_BYTES),
})

export const customRequestSchema = customRequestInputSchema.extend({
  id: z.string(),
  status: requestStatusSchema,
  adminNote: z.string().nullable(),
  createdAt: z.string(),
})

export const productVariantInputSchema = z.object({
  /** Set when editing an existing variant, so orders that hold its stock keep pointing at it. */
  id: z.string().optional(),
  label: localizedInput(80),
  priceTnd: z.number().int().nonnegative(),
  priceEur: z.number().int().nonnegative(),
  stock: z.number().int().min(0).max(9999),
})

export const productInputSchema = z.object({
  ref: z.string().trim().min(1).max(20),
  categoryId: z.string(),
  title: localizedInput(120),
  description: localizedInput(3000).nullable().optional(),
  material: localizedInput(200).nullable().optional(),
  technique: localizedInput(200).nullable().optional(),
  dimensions: z.string().trim().max(120).nullable().optional(),
  weightGrams: z.number().int().min(1).max(500_000),
  lengthCm: z.number().int().min(1).max(1000),
  widthCm: z.number().int().min(1).max(1000),
  heightCm: z.number().int().min(1).max(1000),
  priceTnd: z.number().int().nonnegative(),
  priceEur: z.number().int().nonnegative(),
  stock: z.number().int().min(0).max(9999),
  unique: z.boolean().default(false),
  quoteOnly: z.boolean().default(false),
  featured: z.boolean().default(false),
  status: productStatusSchema.default("draft"),
  images: z
    .array(
      z.object({
        mediaId: z.string().uuid(),
        isMain: z.boolean().default(false),
        alt: localizedInput(200).nullable().optional(),
      }),
    )
    .max(PRODUCT_MAX_IMAGES)
    .default([])
    .superRefine((images, ctx) => {
      if (images.filter((i) => i.isMain).length > 1)
        ctx.addIssue({ code: "custom", message: "Only one photo can be the main one." })
      if (new Set(images.map((i) => i.mediaId)).size !== images.length)
        ctx.addIssue({ code: "custom", message: "Each photo can only be added once." })
    }),
  variants: z.array(productVariantInputSchema).max(8).default([]),
})
export type ProductInput = z.infer<typeof productInputSchema>

export const categoryInputSchema = z.object({
  name: localizedInput(80),
  description: localizedInput(500).nullable().optional(),
  /** A confirmed library photo, null to clear it. */
  imageMediaId: z.string().uuid().nullable().optional(),
  visible: z.boolean().default(true),
})

export const locationInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: localizedInput(1000).nullable().optional(),
  address: z.string().trim().min(1).max(300),
  city: z.string().trim().min(1).max(80),
  country: z.string().trim().min(1).max(80).default("Tunisie"),
  phone: z.string().trim().max(30).nullable().optional(),
  hours: localizedInput(300).nullable().optional(),
  mapUrl: z.url().nullable().optional(),
  imageMediaId: z.string().uuid().nullable().optional(),
  visible: z.boolean().default(true),
})

export const orderListQuerySchema = z.object({
  status: orderStatusSchema.optional(),
  q: z.string().trim().max(80).optional(),
  shipment: shipmentFilterSchema.optional(),
  limit: z.number().int().min(1).max(1000).default(100),
})

export const statsRangeSchema = z.object({ days: z.number().int().min(1).max(365).default(30) })

export const statsSchema = z.object({
  days: z.number().int(),
  /** Paid revenue per currency, in minor units. The two are never added together. */
  revenue: pricesSchema,
  paidOrders: z.number().int(),
  pendingOrders: z.number().int(),
  averageOrder: pricesSchema,
  newRequests: z.number().int(),
  byDay: z.array(z.object({ day: z.string(), TND: z.number().int(), EUR: z.number().int(), orders: z.number().int() })),
  topProducts: z.array(z.object({ ref: z.string(), title: z.string(), quantity: z.number().int() })),
  byCountry: z.array(z.object({ country: z.string(), orders: z.number().int() })),
  lowStock: z.array(z.object({ id: z.string(), ref: z.string(), title: z.string(), stock: z.number().int() })),
  /** Mails that could not be sent and are still waiting for the owner. */
  failedMails: z.number().int(),
  /** Parcels handed to the carrier and not delivered yet. */
  openShipments: z.number().int(),
})

export const mailLogItemSchema = z.object({
  id: z.string().uuid(),
  kind: z.string(),
  to: z.string(),
  subject: z.string(),
  error: z.string().nullable(),
  attempts: z.number().int(),
  createdAt: z.string(),
  orderNumber: z.string().nullable(),
})
export type MailLogItem = z.infer<typeof mailLogItemSchema>

export const emailDomainSchema = z.object({
  state: z.enum(["verified", "pending", "failed", "not_found", "restricted_key", "not_configured", "unavailable"]),
  domain: z.string().nullable(),
  from: z.string(),
  records: z.array(
    z.object({
      purpose: z.string(),
      type: z.string(),
      name: z.string(),
      value: z.string(),
      priority: z.number().int().nullable(),
      status: z.string(),
    }),
  ),
  /** Suggested, never required. */
  dmarc: z.object({ name: z.string(), value: z.string() }).nullable(),
})
export type EmailDomain = z.infer<typeof emailDomainSchema>

/** What the studio's plan stores: dashboard images and customer photos together. */
export const STORAGE_QUOTA_BYTES = 2_500_000_000
/** The meter turns to a warning from this share of the quota. */
export const STORAGE_WARN_RATIO = 0.8
export const STORAGE_LEVELS = ["ok", "warn", "full"] as const
export type StorageLevel = (typeof STORAGE_LEVELS)[number]

/** Long side of a stored picture; the dashboard shrinks to it and the api refuses anything larger. */
export const MEDIA_MAX_SIDE = 2400
/** A smaller picture is a mistake for a ceramics shop. */
export const MEDIA_MIN_SIDE = 200
export const MEDIA_MAX_BYTES = 5 * 1024 * 1024
export const MEDIA_CONTENT_TYPE = "image/webp"

/** Legacy `admin.uploads.sign` only: the dashboard shrinks images first, but Safari may fall back to the original. */
export const UPLOAD_MAX_BYTES = 12 * 1024 * 1024

export const uploadSignSchema = z.object({
  folder: z.enum(["products", "categories", "locations"]),
  contentType: z.enum(["image/jpeg", "image/png", "image/webp", "image/avif"]),
  size: z.number().int().min(1).max(UPLOAD_MAX_BYTES),
})
export const storageUsageSchema = z.object({
  usedBytes: z.number().int(),
  quotaBytes: z.number().int(),
  files: z.number().int(),
  /** Whole percent of the quota in use, 100 and more once full. */
  percent: z.number().int(),
  level: z.enum(STORAGE_LEVELS),
})
export const uploadTargetSchema = z.object({ uploadUrl: z.string(), image: z.string(), publicUrl: z.string() })

export const shippingQuoteInputSchema = z.object({
  items: z.array(cartItemSchema).min(1).max(30),
  country: z.enum(SHIPPING_COUNTRIES),
  currency: currencySchema,
  /** Known once the customer fills the address; without it the price is an estimate. */
  city: z.string().trim().max(80).optional(),
  postalCode: z.string().trim().max(20).optional(),
})

export const shippingQuoteSchema = z.object({
  available: z.boolean(),
  reason: z.enum(["too-heavy", "too-long", "no-zone"]).optional(),
  zoneName: z.string().nullable(),
  chargeableKg: z.number(),
  amountMinor: z.number().int(),
  freeApplied: z.boolean(),
  /** The zone's free-delivery threshold in the quote currency, null when the zone has none. */
  freeOverMinor: z.number().int().nullable(),
  subtotalMinor: z.number().int(),
  /** Who set the price: the carrier's own rate or the studio's flat zone rates. */
  source: z.enum(["aramex", "flat"]),
  /** The carrier would price this once the city is known, so the amount shown may still change. */
  estimate: z.boolean(),
})

export const mediaSourceSchema = z.enum(["bucket", "bundled", "external"])
export const mediaSchema = z.object({
  id: z.string(),
  key: z.string(),
  /** What `imageSrc()` accepts: `s3:<key>` for a bucket file, the path or URL otherwise. */
  src: z.string(),
  filename: z.string(),
  originalName: z.string().nullable(),
  mime: z.string(),
  bytes: z.number().int(),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
  alt: localizedSchema.nullable(),
  tags: z.array(z.string()),
  source: mediaSourceSchema,
  keep: z.boolean(),
  usageCount: z.number().int(),
  unusedSince: z.string().nullable(),
  /** `unusedSince` + 30 days, null when used or pinned. */
  deletesAt: z.string().nullable(),
  /** The root original this photo was cropped from, null for an original or once the original is deleted. */
  croppedFromId: z.string().nullable(),
  createdAt: z.string(),
})
export type Media = z.infer<typeof mediaSchema>

const mediaSide = z.number().int().min(MEDIA_MIN_SIDE).max(MEDIA_MAX_SIDE)
export const mediaSignSchema = z.object({
  originalName: z.string().trim().min(1).max(200),
  contentType: z.literal(MEDIA_CONTENT_TYPE),
  size: z.number().int().min(1).max(MEDIA_MAX_BYTES),
  width: mediaSide,
  height: mediaSide,
  /** sha-256 hex of the compressed file. */
  hash: z.string().regex(/^[a-f0-9]{64}$/),
  tags: z.array(z.string().trim().min(1).max(40)).max(12).default([]),
  /** The photo this upload was cropped from: the new photo remembers its root original and copies its alt and tags. */
  croppedFromId: z.string().uuid().optional(),
})
export const mediaSortSchema = z.enum(["newest", "oldest", "name", "size", "usage"])
export const mediaListQuerySchema = z.object({
  q: z.string().trim().max(80).optional(),
  sort: mediaSortSchema.default("newest"),
  unused: z.boolean().optional(),
  tag: z.string().trim().max(30).optional(),
  offset: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(60).default(40),
})
export const mediaListSchema = z.object({
  items: z.array(mediaSchema),
  total: z.number().int(),
  nextOffset: z.number().int().nullable(),
})
export const mediaUsageSchema = z.object({
  kind: z.enum(["product", "category", "location", "site"]),
  id: z.string(),
  label: z.string(),
  /** Dashboard path of the owner, e.g. `/products/<id>`. */
  href: z.string(),
})
export const mediaDetailSchema = mediaSchema.extend({
  usage: z.array(mediaUsageSchema),
  /** The original still in the library, to crop again from full pixels or restore it. */
  croppedFrom: z
    .object({
      id: z.string(),
      src: z.string(),
      width: z.number().int().nullable(),
      height: z.number().int().nullable(),
    })
    .nullable(),
})
export const mediaReplaceSchema = z.object({ id: z.string().uuid(), by: z.string().uuid() })
export const mediaUpdateSchema = z.object({
  id: z.string().uuid(),
  filename: z.string().trim().min(1).max(80).optional(),
  alt: localizedInput(200).nullable().optional(),
  tags: z.array(z.string().trim().toLowerCase().min(1).max(30)).max(12).optional(),
  keep: z.boolean().optional(),
})
export const mediaTagSchema = z.object({ tag: z.string(), count: z.number().int() })

export const mediaSignResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("existing"), media: mediaSchema }),
  z.object({ status: z.literal("upload"), mediaId: z.string(), uploadUrl: z.string() }),
])

/** Max characters per localized field, shared by the forms and the translate procedure. */
export const AI_FIELD_LIMITS = {
  "product.title": 120,
  "product.description": 3000,
  "product.material": 200,
  "product.technique": 200,
  "variant.label": 80,
  "category.name": 80,
  "category.description": 500,
  "location.description": 1000,
  "location.hours": 300,
  "settings.shippingNote": 500,
} as const
export const aiTranslateFieldSchema = z.enum(Object.keys(AI_FIELD_LIMITS) as [keyof typeof AI_FIELD_LIMITS])
export type AiTranslateField = z.infer<typeof aiTranslateFieldSchema>

export const aiSettingsSchema = z.object({
  model: z.string().default("openai/gpt-oss-120b"),
  reasoningEffort: z.enum(["low", "medium"]).default("low"),
  monthlyCapUsd: z.number().min(0).nullable().default(5),
})
export type AiSettings = z.infer<typeof aiSettingsSchema>

export const aiUsageSchema = z.object({
  month: z.string(),
  requests: z.number().int(),
  tokensIn: z.number().int(),
  tokensOut: z.number().int(),
  costUsd: z.number(),
})
export type AiUsage = z.infer<typeof aiUsageSchema>

export const aiStatusSchema = z.object({
  configured: z.boolean(),
  model: z.string(),
  month: z.string(),
  usage: aiUsageSchema,
  capUsd: z.number().nullable(),
  capReached: z.boolean(),
})
export type AiStatus = z.infer<typeof aiStatusSchema>

export const aiTranslateInputSchema = z.object({
  field: aiTranslateFieldSchema,
  values: z.object({ fr: z.string(), en: z.string(), ar: z.string() }),
})
export type AiTranslateInput = z.infer<typeof aiTranslateInputSchema>

export const aiTranslateOutputSchema = z.object({
  values: z.object({ fr: z.string().optional(), en: z.string().optional(), ar: z.string().optional() }),
  warnings: z.array(z.enum(["length", "arabic_script"])).default([]),
  usage: z.object({ tokensIn: z.number().int(), tokensOut: z.number().int() }),
})
export type AiTranslateOutput = z.infer<typeof aiTranslateOutputSchema>
