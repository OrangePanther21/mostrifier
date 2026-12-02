import { z } from 'zod';

export const ChannelTypeSchema = z.enum(['whatsapp', 'telegram']);
export type ChannelType = z.infer<typeof ChannelTypeSchema>;

export const LanguageSchema = z.enum(['EN', 'ES']);
export type Language = z.infer<typeof LanguageSchema>;

export const OrderSideFilterSchema = z.enum(['all', 'buy', 'sell']);
export type OrderSideFilter = z.infer<typeof OrderSideFilterSchema>;

export const WhatsAppTargetSchema = z.object({
  kind: z.enum(['group', 'contact']),
  groupJid: z.string().optional(),
  groupName: z.string().optional(),
  countryCode: z.string().optional(),
  phoneNumber: z.string().optional()
});

export const TelegramTargetSchema = z.object({
  chatId: z.string().min(1)
});

export const RouteRuleSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  enabled: z.boolean().default(true),
  channel: ChannelTypeSchema,
  whatsappTarget: WhatsAppTargetSchema.optional(),
  telegramTarget: TelegramTargetSchema.optional(),
  /** Empty array = all currencies */
  currencies: z.array(z.string().min(1)).default([]),
  /** Empty array = all monitored nodes (values are hex pubkeys or npubs) */
  nodes: z.array(z.string().min(1)).default([]),
  side: OrderSideFilterSchema.default('all'),
  language: LanguageSchema.default('EN'),
  deleteInactive: z.boolean().default(true),
  dailySummary: z.boolean().default(true),
  orderLinkTemplate: z.string().optional()
});
export type RouteRule = z.infer<typeof RouteRuleSchema>;

export const DailySummarySectionsSchema = z.object({
  btcPrice: z.boolean().default(true),
  priceMovement: z.boolean().default(true),
  offerStats: z.boolean().default(true),
  offerCount: z.boolean().default(true),
  premiumAnalysis: z.boolean().default(true),
  nodeHealth: z.boolean().default(true)
});
export type DailySummarySections = z.infer<typeof DailySummarySectionsSchema>;

export const ClosingModeSchema = z.enum(['none', 'fixed', 'random']);
export type ClosingMode = z.infer<typeof ClosingModeSchema>;

export const DailySummaryConfigSchema = z.object({
  enabled: z.boolean().default(false),
  time: z.string().regex(/^\d{2}:\d{2}$/, 'Must be HH:MM').default('09:00'),
  timezone: z.string().default('UTC'),
  maxCurrencies: z.number().int().min(1).max(10).default(3),
  sections: DailySummarySectionsSchema.default({}),
  closingMode: ClosingModeSchema.default('none'),
  closingMessage: z.string().default(''),
  randomMessages: z.array(z.string()).default([])
});
export type DailySummaryConfig = z.infer<typeof DailySummaryConfigSchema>;

export const NodeMonitorModeSchema = z.enum(['all', 'selected']);
export type NodeMonitorMode = z.infer<typeof NodeMonitorModeSchema>;

export const AppConfigSchema = z.object({
  botEnabled: z.boolean().default(false),
  reconcileIntervalMinutes: z.number().int().min(1).max(120).default(5),
  orderLinkTemplate: z
    .string()
    .default('https://mostro.network/app/#/order_link?link={mostroLink}'),
  relays: z
    .array(z.string().min(1))
    .default([
      'wss://relay.mostro.network',
      'wss://nos.lol',
      'wss://relay.damus.io'
    ]),
  allowLocalRelays: z.boolean().default(false),
  nodeMonitorMode: NodeMonitorModeSchema.default('all'),
  /** Hex pubkeys of specifically selected/pinned Mostro nodes */
  selectedNodes: z.array(z.string().min(1)).default([]),
  channels: z
    .object({
      whatsapp: z
        .object({
          enabled: z.boolean().default(true)
        })
        .default({ enabled: true }),
      telegram: z
        .object({
          enabled: z.boolean().default(false),
          botToken: z.string().default('')
        })
        .default({ enabled: false, botToken: '' })
    })
    .default({
      whatsapp: { enabled: true },
      telegram: { enabled: false, botToken: '' }
    }),
  routes: z.array(RouteRuleSchema).default([]),
  dailySummary: DailySummaryConfigSchema.default({})
});

export type AppConfig = z.infer<typeof AppConfigSchema>;

export const DEFAULT_CURRENCIES = [
  'USD', 'EUR', 'GBP', 'ARS', 'VES', 'BRL', 'MXN', 'COP', 'CLP', 'PEN',
  'UYU', 'PYG', 'BOB', 'CRC', 'DOP', 'GTQ', 'HNL', 'NIO', 'PAB', 'CUP',
  'CAD', 'AUD', 'NZD', 'CHF', 'SEK', 'NOK', 'DKK', 'PLN', 'CZK', 'HUF',
  'RON', 'TRY', 'RUB', 'JPY', 'CNY', 'HKD', 'SGD', 'KRW', 'INR', 'THB',
  'MYR', 'PHP', 'TWD', 'ZAR', 'NGN', 'KES', 'AED', 'SAR', 'ILS',
  'USDT', 'USDC', 'BTC', 'LBTC', 'RBTC'
] as const;

export const CURRENCY_FLAGS: Record<string, string> = {
  USD: '🇺🇸', EUR: '🇪🇺', GBP: '🇬🇧', ARS: '🇦🇷', VES: '🇻🇪', BRL: '🇧🇷',
  MXN: '🇲🇽', COP: '🇨🇴', CLP: '🇨🇱', PEN: '🇵🇪', UYU: '🇺🇾', PYG: '🇵🇾',
  BOB: '🇧🇴', CRC: '🇨🇷', DOP: '🇩🇴', GTQ: '🇬🇹', HNL: '🇭🇳', NIO: '🇳🇮',
  PAB: '🇵🇦', CUP: '🇨🇺', CAD: '🇨🇦', AUD: '🇦🇺', NZD: '🇳🇿', CHF: '🇨🇭',
  SEK: '🇸🇪', NOK: '🇳🇴', DKK: '🇩🇰', PLN: '🇵🇱', CZK: '🇨🇿', HUF: '🇭🇺',
  RON: '🇷🇴', TRY: '🇹🇷', RUB: '🇷🇺', JPY: '🇯🇵', CNY: '🇨🇳', HKD: '🇭🇰',
  SGD: '🇸🇬', KRW: '🇰🇷', INR: '🇮🇳', THB: '🇹🇭', MYR: '🇲🇾', PHP: '🇵🇭',
  TWD: '🇹🇼', ZAR: '🇿🇦', NGN: '🇳🇬', KES: '🇰🇪', AED: '🇦🇪', SAR: '🇸🇦',
  ILS: '🇮🇱', USDT: '💵', USDC: '💵', BTC: '₿', LBTC: '💧', RBTC: '₿'
};

export const COUNTRY_CODES = [
  { code: 'AR', dialCode: '+54', name: 'Argentina', flag: '🇦🇷' },
  { code: 'AU', dialCode: '+61', name: 'Australia', flag: '🇦🇺' },
  { code: 'AT', dialCode: '+43', name: 'Austria', flag: '🇦🇹' },
  { code: 'BE', dialCode: '+32', name: 'Belgium', flag: '🇧🇪' },
  { code: 'BO', dialCode: '+591', name: 'Bolivia', flag: '🇧🇴' },
  { code: 'BR', dialCode: '+55', name: 'Brazil', flag: '🇧🇷' },
  { code: 'CA', dialCode: '+1', name: 'Canada', flag: '🇨🇦' },
  { code: 'CL', dialCode: '+56', name: 'Chile', flag: '🇨🇱' },
  { code: 'CO', dialCode: '+57', name: 'Colombia', flag: '🇨🇴' },
  { code: 'CR', dialCode: '+506', name: 'Costa Rica', flag: '🇨🇷' },
  { code: 'CU', dialCode: '+53', name: 'Cuba', flag: '🇨🇺' },
  { code: 'CZ', dialCode: '+420', name: 'Czech Republic', flag: '🇨🇿' },
  { code: 'DK', dialCode: '+45', name: 'Denmark', flag: '🇩🇰' },
  { code: 'DO', dialCode: '+1', name: 'Dominican Republic', flag: '🇩🇴' },
  { code: 'EC', dialCode: '+593', name: 'Ecuador', flag: '🇪🇨' },
  { code: 'SV', dialCode: '+503', name: 'El Salvador', flag: '🇸🇻' },
  { code: 'FI', dialCode: '+358', name: 'Finland', flag: '🇫🇮' },
  { code: 'FR', dialCode: '+33', name: 'France', flag: '🇫🇷' },
  { code: 'DE', dialCode: '+49', name: 'Germany', flag: '🇩🇪' },
  { code: 'GR', dialCode: '+30', name: 'Greece', flag: '🇬🇷' },
  { code: 'GT', dialCode: '+502', name: 'Guatemala', flag: '🇬🇹' },
  { code: 'HN', dialCode: '+504', name: 'Honduras', flag: '🇭🇳' },
  { code: 'HU', dialCode: '+36', name: 'Hungary', flag: '🇭🇺' },
  { code: 'IN', dialCode: '+91', name: 'India', flag: '🇮🇳' },
  { code: 'IE', dialCode: '+353', name: 'Ireland', flag: '🇮🇪' },
  { code: 'IT', dialCode: '+39', name: 'Italy', flag: '🇮🇹' },
  { code: 'JP', dialCode: '+81', name: 'Japan', flag: '🇯🇵' },
  { code: 'MX', dialCode: '+52', name: 'Mexico', flag: '🇲🇽' },
  { code: 'NL', dialCode: '+31', name: 'Netherlands', flag: '🇳🇱' },
  { code: 'NZ', dialCode: '+64', name: 'New Zealand', flag: '🇳🇿' },
  { code: 'NI', dialCode: '+505', name: 'Nicaragua', flag: '🇳🇮' },
  { code: 'NO', dialCode: '+47', name: 'Norway', flag: '🇳🇴' },
  { code: 'PA', dialCode: '+507', name: 'Panama', flag: '🇵🇦' },
  { code: 'PY', dialCode: '+595', name: 'Paraguay', flag: '🇵🇾' },
  { code: 'PE', dialCode: '+51', name: 'Peru', flag: '🇵🇪' },
  { code: 'PL', dialCode: '+48', name: 'Poland', flag: '🇵🇱' },
  { code: 'PT', dialCode: '+351', name: 'Portugal', flag: '🇵🇹' },
  { code: 'RO', dialCode: '+40', name: 'Romania', flag: '🇷🇴' },
  { code: 'SK', dialCode: '+421', name: 'Slovakia', flag: '🇸🇰' },
  { code: 'ZA', dialCode: '+27', name: 'South Africa', flag: '🇿🇦' },
  { code: 'ES', dialCode: '+34', name: 'Spain', flag: '🇪🇸' },
  { code: 'SE', dialCode: '+46', name: 'Sweden', flag: '🇸🇪' },
  { code: 'CH', dialCode: '+41', name: 'Switzerland', flag: '🇨🇭' },
  { code: 'TR', dialCode: '+90', name: 'Turkey', flag: '🇹🇷' },
  { code: 'GB', dialCode: '+44', name: 'United Kingdom', flag: '🇬🇧' },
  { code: 'US', dialCode: '+1', name: 'United States', flag: '🇺🇸' },
  { code: 'UY', dialCode: '+598', name: 'Uruguay', flag: '🇺🇾' },
  { code: 'VE', dialCode: '+58', name: 'Venezuela', flag: '🇻🇪' }
];
