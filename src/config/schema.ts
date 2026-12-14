import { z } from 'zod';

export const ChannelTypeSchema = z.enum(['whatsapp', 'telegram', 'signal']);
export type ChannelType = z.infer<typeof ChannelTypeSchema>;

export const LanguageSchema = z.enum(['EN', 'ES']);
export type Language = z.infer<typeof LanguageSchema>;

export const OrderSideFilterSchema = z.enum(['all', 'buy', 'sell']);
export type OrderSideFilter = z.infer<typeof OrderSideFilterSchema>;

export const CurrencyCodeSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9]{2,16}$/, 'Invalid currency code');

const OrderLinkTemplateSchema = z
  .string()
  .trim()
  .max(2048)
  .refine((value) => value === '' || /^https?:\/\//i.test(value), {
    message: 'Order link templates must use HTTP(S) or be empty'
  });

export const WhatsAppTargetSchema = z.object({
  kind: z.enum(['group', 'contact']),
  groupJid: z.string().max(320).optional(),
  groupName: z.string().max(200).optional(),
  countryCode: z.string().max(8).optional(),
  phoneNumber: z.string().max(32).optional()
});

export const TelegramTargetSchema = z.object({
  chatId: z.string().trim().min(1).max(128)
});

export const SignalTargetSchema = z.object({
  kind: z.enum(['group', 'contact']),
  groupId: z.string().trim().max(320).optional(),
  groupName: z.string().trim().max(200).optional(),
  recipient: z.string().trim().max(128).optional()
});

const SignalApiUrlSchema = z
  .string()
  .trim()
  .max(2048)
  .refine(
    (value) => {
      if (value === '') return true;
      try {
        const parsed = new URL(value);
        return (
          (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
          Boolean(parsed.hostname) &&
          !parsed.username &&
          !parsed.password
        );
      } catch {
        return false;
      }
    },
    { message: 'Signal API URL must be a valid http:// or https:// URL without credentials' }
  );

export const PeriodicSummaryPeriodSchema = z.enum(['weekly', 'monthly', 'quarterly']);
export type PeriodicSummaryPeriod = z.infer<typeof PeriodicSummaryPeriodSchema>;

export const PeriodicSummaryFormatSchema = z.enum(['infographic', 'text']);
export type PeriodicSummaryFormat = z.infer<typeof PeriodicSummaryFormatSchema>;

export const PeriodicRouteFormatSchema = z.enum(['default', 'infographic', 'text']);
export type PeriodicRouteFormat = z.infer<typeof PeriodicRouteFormatSchema>;

export const PeriodicSummaryNodeScopeSchema = z.enum(['route', 'specific']);
export type PeriodicSummaryNodeScope = z.infer<typeof PeriodicSummaryNodeScopeSchema>;

export const PeriodicSummaryIconModeSchema = z.enum(['auto', 'custom', 'default', 'none']);
export type PeriodicSummaryIconMode = z.infer<typeof PeriodicSummaryIconModeSchema>;

export const PeriodicSummaryThemeSchema = z.enum(['dark', 'light']);
export type PeriodicSummaryTheme = z.infer<typeof PeriodicSummaryThemeSchema>;

export const PeriodicSummaryPremiumStatSchema = z.enum(['median', 'average']);
export type PeriodicSummaryPremiumStat = z.infer<typeof PeriodicSummaryPremiumStatSchema>;

export const RouteRuleSchema = z.object({
  id: z.string().trim().min(1).max(128),
  name: z.string().trim().min(1).max(200),
  enabled: z.boolean().default(true),
  channel: ChannelTypeSchema,
  whatsappTarget: WhatsAppTargetSchema.optional(),
  telegramTarget: TelegramTargetSchema.optional(),
  signalTarget: SignalTargetSchema.optional(),
  /** Empty array = all currencies */
  currencies: z.array(CurrencyCodeSchema).max(50).default([]),
  /** Empty array = all monitored nodes (values are hex pubkeys or npubs) */
  nodes: z.array(z.string().trim().min(1).max(128)).max(100).default([]),
  side: OrderSideFilterSchema.default('all'),
  language: LanguageSchema.default('EN'),
  deleteInactive: z.boolean().default(true),
  dailySummary: z.boolean().default(true),
  weeklySummary: z.boolean().default(false),
  monthlySummary: z.boolean().default(false),
  quarterlySummary: z.boolean().default(false),
  periodicSummaryFormat: PeriodicRouteFormatSchema.default('default'),
  includeHashtags: z.boolean().default(false),
  orderLinkTemplate: OrderLinkTemplateSchema.optional()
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

export const PremiumSourceSchema = z.enum(['completed_fallback', 'completed_only', 'all_listed']);
export type PremiumSource = z.infer<typeof PremiumSourceSchema>;

export const DailySummaryConfigSchema = z.object({
  enabled: z.boolean().default(false),
  time: z.string().regex(/^\d{2}:\d{2}$/, 'Must be HH:MM').default('09:00'),
  timezone: z.string().max(100).default('UTC'),
  maxCurrencies: z.number().int().min(1).max(10).default(3),
  premiumSource: PremiumSourceSchema.default('completed_fallback'),
  sections: DailySummarySectionsSchema.default({
    btcPrice: true,
    priceMovement: true,
    offerStats: true,
    offerCount: true,
    premiumAnalysis: true,
    nodeHealth: true
  }),
  closingMode: ClosingModeSchema.default('none'),
  closingMessage: z.string().max(2000).default(''),
  randomMessages: z.array(z.string().max(1000)).max(50).default([])
});
export type DailySummaryConfig = z.infer<typeof DailySummaryConfigSchema>;

export const PeriodicSummaryPeriodsSchema = z.object({
  weekly: z.boolean().default(false),
  monthly: z.boolean().default(false),
  quarterly: z.boolean().default(false)
});
export type PeriodicSummaryPeriods = z.infer<typeof PeriodicSummaryPeriodsSchema>;

export const PeriodicSummaryMetricsSchema = z.object({
  totalVolume: z.boolean().default(true),
  totalTrades: z.boolean().default(true),
  averageTradeAmount: z.boolean().default(true),
  medianTradeAmount: z.boolean().default(false),
  averageTradesPerDay: z.boolean().default(true),
  averagePremium: z.boolean().default(true),
  completionRate: z.boolean().default(true),
  fillRate: z.boolean().default(false),
  periodComparison: z.boolean().default(true),
  volumeChart: z.boolean().default(true),
  buySellSplit: z.boolean().default(true),
  nodeHealth: z.boolean().default(true),
  allTimeVolume: z.boolean().default(true)
});
export type PeriodicSummaryMetrics = z.infer<typeof PeriodicSummaryMetricsSchema>;

export const PeriodicSummaryBrandingSchema = z.object({
  title: z.string().trim().max(80).default(''),
  subtitle: z.string().trim().max(120).default(''),
  footer: z.string().trim().max(120).default('Powered by Mostrifier'),
  iconMode: PeriodicSummaryIconModeSchema.default('auto'),
  theme: PeriodicSummaryThemeSchema.default('dark')
});
export type PeriodicSummaryBranding = z.infer<typeof PeriodicSummaryBrandingSchema>;

export const DEFAULT_PERIODIC_SUMMARY_CONFIG = {
  periods: {
    weekly: false,
    monthly: false,
    quarterly: false
  },
  time: '10:00',
  timezone: 'UTC',
  format: 'infographic' as const,
  nodeScope: 'route' as const,
  specificNode: '',
  maxCurrencies: 3,
  skipEmptyPeriods: true,
  pinMessage: false,
  premiumStat: 'median' as const,
  branding: {
    title: '',
    subtitle: '',
    footer: 'Powered by Mostrifier',
    iconMode: 'auto' as const,
    theme: 'dark' as const
  },
  metrics: {
    totalVolume: true,
    totalTrades: true,
    averageTradeAmount: true,
    medianTradeAmount: false,
    averageTradesPerDay: true,
    averagePremium: true,
    completionRate: true,
    fillRate: false,
    periodComparison: true,
    volumeChart: true,
    buySellSplit: true,
    nodeHealth: true,
    allTimeVolume: true
  },
  closingMode: 'none' as const,
  closingMessage: '',
  randomMessages: [] as string[]
};

export const PeriodicSummaryConfigSchema = z.object({
  periods: PeriodicSummaryPeriodsSchema.default(DEFAULT_PERIODIC_SUMMARY_CONFIG.periods),
  time: z.string().regex(/^\d{2}:\d{2}$/, 'Must be HH:MM').default('10:00'),
  timezone: z.string().max(100).default('UTC'),
  format: PeriodicSummaryFormatSchema.default('infographic'),
  nodeScope: PeriodicSummaryNodeScopeSchema.default('route'),
  specificNode: z.string().trim().max(128).default(''),
  maxCurrencies: z.number().int().min(1).max(5).default(3),
  skipEmptyPeriods: z.boolean().default(true),
  pinMessage: z.boolean().default(false),
  premiumStat: PeriodicSummaryPremiumStatSchema.default('median'),
  branding: PeriodicSummaryBrandingSchema.default(DEFAULT_PERIODIC_SUMMARY_CONFIG.branding),
  metrics: PeriodicSummaryMetricsSchema.default(DEFAULT_PERIODIC_SUMMARY_CONFIG.metrics),
  closingMode: ClosingModeSchema.default('none'),
  closingMessage: z.string().max(2000).default(''),
  randomMessages: z.array(z.string().max(1000)).max(50).default([])
});
export type PeriodicSummaryConfig = z.infer<typeof PeriodicSummaryConfigSchema>;

const TorProxyUrlSchema = z
  .string()
  .trim()
  .max(2048)
  .refine(
    (value) => {
      if (value === '') return true;
      try {
        const parsed = new URL(value);
        return (parsed.protocol === 'socks5h:' || parsed.protocol === 'socks5:') && Boolean(parsed.hostname);
      } catch {
        return false;
      }
    },
    { message: 'Tor proxy URL must be a valid socks5h:// (or socks5://) URL' }
  );

export const TorConfigSchema = z.object({
  enabled: z.boolean().default(false),
  proxyUrl: TorProxyUrlSchema.default('socks5h://127.0.0.1:9050'),
  routeNostr: z.boolean().default(true),
  routePrices: z.boolean().default(true),
  routeTelegram: z.boolean().default(true),
  /** Off by default — Meta frequently blocks/flags Tor exit IPs */
  routeWhatsApp: z.boolean().default(false)
});
export type TorConfig = z.infer<typeof TorConfigSchema>;

export const LinkShortenerModeSchema = z.enum(['none', 'builtin', 'external']);
export type LinkShortenerMode = z.infer<typeof LinkShortenerModeSchema>;

export const ExternalShortenerProviderSchema = z.enum(['isgd', 'shlink', 'yourls', 'custom']);
export type ExternalShortenerProvider = z.infer<typeof ExternalShortenerProviderSchema>;

const HttpUrlNoCredentialsSchema = z
  .string()
  .trim()
  .max(2048)
  .refine(
    (value) => {
      if (value === '') return true;
      try {
        const parsed = new URL(value);
        return (
          (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
          Boolean(parsed.hostname) &&
          !parsed.username &&
          !parsed.password
        );
      } catch {
        return false;
      }
    },
    { message: 'URL must be a valid http:// or https:// URL without credentials' }
  );

export const LinkShortenerConfigSchema = z.object({
  mode: LinkShortenerModeSchema.default('none'),
  /** Public base URL exposing Mostrifier's `/o/:code` redirect endpoint (e.g. https://go.yourdomain.com) */
  builtinBaseUrl: HttpUrlNoCredentialsSchema.default(''),
  /** Expiration for built-in short codes in days (1–90) */
  builtinTtlDays: z.number().int().min(1).max(90).default(7),
  /** External shortener provider (only used when mode === 'external') */
  externalProvider: ExternalShortenerProviderSchema.default('shlink'),
  /** API URL for Shlink / YOURLS / custom shortener (unused for isgd) */
  externalApiUrl: HttpUrlNoCredentialsSchema.default(''),
  /** Optional API key / signature token (Shlink X-Api-Key, YOURLS signature, or custom Bearer token) */
  externalApiKey: z.string().max(512).default(''),
  /** Optional Shlink custom short domain */
  externalDomain: z.string().trim().max(255).default(''),
  /** Explicit acknowledgement that third-party shorteners can observe trader IPs & clicked orders */
  privacyWarningAccepted: z.boolean().default(false)
});
export type LinkShortenerConfig = z.infer<typeof LinkShortenerConfigSchema>;

export const NodeMonitorModeSchema = z.enum(['all', 'selected']);
export type NodeMonitorMode = z.infer<typeof NodeMonitorModeSchema>;

export const AppConfigSchema = z.object({
  botEnabled: z.boolean().default(false),
  reconcileIntervalMinutes: z.number().int().min(1).max(120).default(5),
  orderLinkTemplate: OrderLinkTemplateSchema.default(
    'https://app.mostro.network/#/order_link?link={mostroLink}'
  ),
  relays: z
    .array(z.string().trim().min(1).max(2048))
    .min(1)
    .max(20)
    .default([
      'wss://relay.mostro.network',
      'wss://nos.lol',
      'wss://relay.damus.io'
    ]),
  allowLocalRelays: z.boolean().default(false),
  nodeMonitorMode: NodeMonitorModeSchema.default('selected'),
  /** Hex pubkeys of specifically selected/pinned Mostro nodes */
  selectedNodes: z.array(z.string().trim().min(1).max(128)).max(100).default([]),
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
          botToken: z.string().max(256).default('')
        })
        .default({ enabled: false, botToken: '' }),
      signal: z
        .object({
          enabled: z.boolean().default(false),
          apiUrl: SignalApiUrlSchema.default('http://signal-api:8080'),
          phoneNumber: z.string().trim().max(32).default('')
        })
        .default({ enabled: false, apiUrl: 'http://signal-api:8080', phoneNumber: '' })
    })
    .default({
      whatsapp: { enabled: true },
      telegram: { enabled: false, botToken: '' },
      signal: { enabled: false, apiUrl: 'http://signal-api:8080', phoneNumber: '' }
    }),
  routes: z.array(RouteRuleSchema).max(100).default([]),
  tor: TorConfigSchema.default({
    enabled: false,
    proxyUrl: 'socks5h://127.0.0.1:9050',
    routeNostr: true,
    routePrices: true,
    routeTelegram: true,
    routeWhatsApp: false
  }),
  linkShortener: LinkShortenerConfigSchema.default({
    mode: 'none',
    builtinBaseUrl: '',
    builtinTtlDays: 7,
    externalProvider: 'shlink',
    externalApiUrl: '',
    externalApiKey: '',
    externalDomain: '',
    privacyWarningAccepted: false
  }),
  dailySummary: DailySummaryConfigSchema.default({
    enabled: false,
    time: '09:00',
    timezone: 'UTC',
    maxCurrencies: 3,
    premiumSource: 'completed_fallback',
    sections: {
      btcPrice: true,
      priceMovement: true,
      offerStats: true,
      offerCount: true,
      premiumAnalysis: true,
      nodeHealth: true
    },
    closingMode: 'none',
    closingMessage: '',
    randomMessages: []
  }),
  periodicSummary: PeriodicSummaryConfigSchema.default(DEFAULT_PERIODIC_SUMMARY_CONFIG)
});

export type AppConfig = z.infer<typeof AppConfigSchema>;

export const BotToggleSchema = z.object({ enabled: z.boolean() }).strict();
export const NodeInputSchema = z
  .object({
    pubkeyOrNpub: z.string().trim().min(1).max(128),
    name: z.string().trim().max(200).optional()
  })
  .strict();
export const SummaryTestSchema = z
  .object({ routeId: z.string().trim().min(1).max(128).optional() })
  .strict();

const DailySummarySectionsDraftSchema = z
  .object({
    btcPrice: z.boolean().optional(),
    priceMovement: z.boolean().optional(),
    offerStats: z.boolean().optional(),
    offerCount: z.boolean().optional(),
    premiumAnalysis: z.boolean().optional(),
    nodeHealth: z.boolean().optional()
  })
  .strict();

const DailySummaryDraftSchema = z
  .object({
    enabled: z.boolean().optional(),
    time: z.string().regex(/^\d{2}:\d{2}$/, 'Must be HH:MM').optional(),
    timezone: z.string().max(100).optional(),
    maxCurrencies: z.number().int().min(1).max(10).optional(),
    premiumSource: PremiumSourceSchema.optional(),
    sections: DailySummarySectionsDraftSchema.optional(),
    closingMode: ClosingModeSchema.optional(),
    closingMessage: z.string().max(2000).optional(),
    randomMessages: z.array(z.string().max(1000)).max(50).optional()
  })
  .strict();

export const SummaryPreviewSchema = z
  .object({
    dailySummary: DailySummaryDraftSchema.optional(),
    language: LanguageSchema.optional(),
    currencies: z.array(CurrencyCodeSchema).max(10).optional()
  })
  .strict();

const PeriodicSummaryDraftSchema = z
  .object({
    periods: PeriodicSummaryPeriodsSchema.partial().optional(),
    time: z.string().regex(/^\d{2}:\d{2}$/, 'Must be HH:MM').optional(),
    timezone: z.string().max(100).optional(),
    format: PeriodicSummaryFormatSchema.optional(),
    nodeScope: PeriodicSummaryNodeScopeSchema.optional(),
    specificNode: z.string().trim().max(128).optional(),
    maxCurrencies: z.number().int().min(1).max(5).optional(),
    skipEmptyPeriods: z.boolean().optional(),
    pinMessage: z.boolean().optional(),
    premiumStat: PeriodicSummaryPremiumStatSchema.optional(),
    branding: PeriodicSummaryBrandingSchema.partial().optional(),
    metrics: PeriodicSummaryMetricsSchema.partial().optional(),
    closingMode: ClosingModeSchema.optional(),
    closingMessage: z.string().max(2000).optional(),
    randomMessages: z.array(z.string().max(1000)).max(50).optional()
  })
  .strict();

export const PeriodicSummaryPreviewSchema = z
  .object({
    period: PeriodicSummaryPeriodSchema.default('weekly'),
    periodicSummary: PeriodicSummaryDraftSchema.optional(),
    language: LanguageSchema.optional(),
    useSampleData: z.boolean().optional(),
    routeId: z.string().trim().min(1).max(128).optional()
  })
  .strict();

export const PeriodicSummaryTestSchema = z
  .object({
    period: PeriodicSummaryPeriodSchema.default('weekly'),
    routeId: z.string().trim().min(1).max(128).optional(),
    useSampleData: z.boolean().optional()
  })
  .strict();

export const PeriodicSummaryIconUploadSchema = z
  .object({
    dataUrl: z.string().min(16).max(400_000)
  })
  .strict();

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
