// file: packages/types/src/platform-api.ts
// Request and response bodies of the /platform API, shared by the px402 server and CLI. Route contract bodies whose rules depend on runtime price bounds live in
// platform-routes.ts and are parsed by the handler, so the import body carries the contract as unknown here.
import { z } from "zod";
import {
  BaseUnitsStringSchema,
  BindingModeSchema,
  HttpMethodSchema,
  IsoDateTimeSchema,
  RouteIdSchema,
  ShieldedAddressSchema,
  SolanaAddressSchema,
  UlidSchema,
  X402NetworkSchema,
} from "./common";
import { FingerprintSchema } from "./fingerprint";
import { HostnameSchema, OrgSlugSchema, ProviderSlugSchema, RouteKeySchema } from "./platform";
import { CLAIM_DOMAIN, PRIVATE_TRANSFER_SCHEME, X402_VERSION } from "./x402";

const lowerUuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, "expected a lowercase uuid");
const jsonObject = z.record(z.string(), z.unknown());
const count = z.number().int().nonnegative();

export const ORG_STATUS_VALUES = ["pending", "approved", "rejected", "suspended"] as const;
export const DOMAIN_STATUS_VALUES = ["pending", "verified", "failing", "revoked"] as const;
export const OrgRoleSchema = z.enum(["owner", "member"]);
export type OrgRole = z.infer<typeof OrgRoleSchema>;

// Orgs and members

export const OrgSchema = z.strictObject({
  id: UlidSchema,
  slug: OrgSlugSchema,
  name: z.string(),
  status: z.enum(ORG_STATUS_VALUES),
  statusReason: z.string().nullable(),
  statusChangedAt: IsoDateTimeSchema,
  createdAt: IsoDateTimeSchema,
});
export type OrgView = z.infer<typeof OrgSchema>;

export const OrgMemberSchema = z.strictObject({
  userId: UlidSchema,
  turnkeySubOrgId: lowerUuid,
  role: OrgRoleSchema,
  createdAt: IsoDateTimeSchema,
});
export type OrgMemberView = z.infer<typeof OrgMemberSchema>;

/** POST /platform/me. Empty body; the caller comes from the Mint JWT. */
export const MeResponseSchema = z.strictObject({
  userId: UlidSchema,
  subOrgId: lowerUuid,
  isAdmin: z.boolean(),
  memberships: z.array(z.strictObject({ org: OrgSchema, role: OrgRoleSchema })),
});
export type MeResponse = z.infer<typeof MeResponseSchema>;

/** POST /platform/orgs */
export const CreateOrgRequestSchema = z.strictObject({ slug: OrgSlugSchema, name: z.string().trim().min(1).max(80) });
export type CreateOrgRequest = z.infer<typeof CreateOrgRequestSchema>;

/** GET /platform/orgs/:orgId and POST /platform/org-invites/:orgId/accept. `role` is the caller's own role. */
export const OrgDetailResponseSchema = z.strictObject({ org: OrgSchema, role: OrgRoleSchema, members: z.array(OrgMemberSchema) });
export type OrgDetailResponse = z.infer<typeof OrgDetailResponseSchema>;

/**
 * POST /platform/orgs/:orgId/members. Creates or renews a member invite the user accepts with
 * POST /platform/org-invites/:orgId/accept; the answer is the same whether or not the id has a px402 account.
 */
export const AddMemberRequestSchema = z.strictObject({ userId: UlidSchema });
export type AddMemberRequest = z.infer<typeof AddMemberRequestSchema>;

export const OrgInviteKindSchema = z.enum(["member", "owner"]);
export type OrgInviteKind = z.infer<typeof OrgInviteKindSchema>;

/** A pending invite as the org's owner sees it: answer of POST .../members and .../owner, and GET .../invites. */
export const OrgInviteSchema = z.strictObject({
  orgId: UlidSchema,
  userId: UlidSchema,
  kind: OrgInviteKindSchema,
  invitedBy: UlidSchema,
  createdAt: IsoDateTimeSchema,
  expiresAt: IsoDateTimeSchema,
});
export type OrgInviteView = z.infer<typeof OrgInviteSchema>;

/** GET /platform/orgs/:orgId/invites: the org's pending, unexpired invites. Owner only. */
export const OrgInviteListResponseSchema = z.strictObject({ invites: z.array(OrgInviteSchema) });

/** DELETE /platform/orgs/:orgId/invites/:userId. Owner only. */
export const RevokeOrgInviteResponseSchema = z.strictObject({ revoked: z.literal(true) });

/** GET /platform/org-invites: the invites addressed to the caller. */
export const MyOrgInvitesResponseSchema = z.strictObject({
  invites: z.array(
    z.strictObject({ org: OrgSchema, kind: OrgInviteKindSchema, createdAt: IsoDateTimeSchema, expiresAt: IsoDateTimeSchema }),
  ),
});
export type MyOrgInvitesResponse = z.infer<typeof MyOrgInvitesResponseSchema>;

/** POST /platform/org-invites/:orgId/decline */
export const DeclineOrgInviteResponseSchema = z.strictObject({ declined: z.literal(true) });

/** DELETE /platform/orgs/:orgId/members/:userId */
export const RemoveMemberResponseSchema = z.strictObject({ removed: z.literal(true) });

/** POST /platform/orgs/:orgId/owner: an owner invite to a current member, who accepts it to take ownership. */
export const TransferOwnerRequestSchema = z.strictObject({ userId: UlidSchema });
export type TransferOwnerRequest = z.infer<typeof TransferOwnerRequestSchema>;

/** GET /platform/domains?orgId= and GET /platform/providers?orgId= */
export const ListByOrgQuerySchema = z.strictObject({ orgId: UlidSchema });

// Domains

export const DomainSchema = z.strictObject({
  id: UlidSchema,
  orgId: UlidSchema,
  hostname: HostnameSchema,
  status: z.enum(DOMAIN_STATUS_VALUES),
  tokenExpiresAt: IsoDateTimeSchema,
  verifiedAt: IsoDateTimeSchema.nullable(),
  lastCheckedAt: IsoDateTimeSchema.nullable(),
  lastOkAt: IsoDateTimeSchema.nullable(),
  failureCount: z.number().int().min(0).max(3),
  createdAt: IsoDateTimeSchema,
});
export type DomainView = z.infer<typeof DomainSchema>;

/** POST /platform/domains: 201 for a new challenge, 200 when a pending one is reissued. */
export const CreateDomainRequestSchema = z.strictObject({ orgId: UlidSchema, hostname: HostnameSchema });
export type CreateDomainRequest = z.infer<typeof CreateDomainRequestSchema>;

/** The token is shown only here; the server keeps its sha256. */
export const DomainChallengeResponseSchema = z.strictObject({
  domain: DomainSchema,
  txtName: z.string(), // _px402-challenge.<hostname>
  txtValue: z.string().regex(/^px402-verify=[A-Za-z0-9_-]{22}$/),
});
export type DomainChallengeResponse = z.infer<typeof DomainChallengeResponseSchema>;

export const DomainListResponseSchema = z.strictObject({ domains: z.array(DomainSchema) });

/** POST /platform/domains/:id/check. A 200 means both resolvers saw the record; any other outcome is an error body. */
export const DomainCheckResponseSchema = z.strictObject({ domain: DomainSchema });
export type DomainCheckResponse = z.infer<typeof DomainCheckResponseSchema>;

// Providers

export const ProviderSchema = z.strictObject({
  id: UlidSchema,
  orgId: UlidSchema,
  slug: z.string(), // the seeded builtin "demo" is reserved, so ProviderSlugSchema would refuse it
  kind: z.enum(["upstream", "builtin"]),
  status: z.enum(["pending", "approved", "rejected", "suspended"]),
  statusReason: z.string().nullable(),
  statusChangedAt: IsoDateTimeSchema,
  displayName: z.string(),
  description: z.string(),
  domainId: UlidSchema.nullable(),
  upstreamUrl: z.string().nullable(),
  createdAt: IsoDateTimeSchema,
});
export type ProviderView = z.infer<typeof ProviderSchema>;

/** POST /platform/providers. The domain must be live in the same org; the URL is checked by upstreamUrlProblem and probed. */
export const CreateProviderRequestSchema = z.strictObject({
  orgId: UlidSchema,
  slug: ProviderSlugSchema,
  displayName: z.string().trim().min(1).max(80),
  description: z.string().max(1000).optional(),
  domainId: UlidSchema,
  upstreamUrl: z.string().max(2048),
});
export type CreateProviderRequest = z.infer<typeof CreateProviderRequestSchema>;

/** PATCH /platform/providers/:id. domainId and upstreamUrl are owner-only; a host or domain change re-queues review. */
export const UpdateProviderRequestSchema = z
  .strictObject({
    displayName: z.string().trim().min(1).max(80).optional(),
    description: z.string().max(1000).optional(),
    domainId: UlidSchema.optional(),
    upstreamUrl: z.string().max(2048).optional(),
  })
  .refine((b) => Object.values(b).some((v) => v !== undefined), "at least one field");
export type UpdateProviderRequest = z.infer<typeof UpdateProviderRequestSchema>;

export const ProviderListResponseSchema = z.strictObject({ providers: z.array(ProviderSchema) });

/** POST /platform/providers/:id/secret. Sent with Cache-Control: no-store; this is the only time it is shown. */
export const RotateSecretResponseSchema = z.strictObject({ secret: z.string().min(1), header: z.literal("x-px402-proxy-secret") });
export type RotateSecretResponse = z.infer<typeof RotateSecretResponseSchema>;

// Receiver import

/** POST /platform/providers/:id/receiver/prepare. The wallet is bound into the Mint JWT with the body. */
export const ReceiverPrepareRequestSchema = z.strictObject({ walletAddress: SolanaAddressSchema });
export type ReceiverPrepareRequest = z.infer<typeof ReceiverPrepareRequestSchema>;

export const ReceiverPrepareResponseSchema = z.strictObject({
  sessionId: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
  publicKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/), // X25519, 32 raw bytes
  fingerprint: FingerprintSchema,
  walletAddress: SolanaAddressSchema,
  expiresAt: IsoDateTimeSchema,
});
export type ReceiverPrepareResponse = z.infer<typeof ReceiverPrepareResponseSchema>;

/** The encrypted seed export (privacy's SeedExportFileSchema owns the exact rules; this only bounds the wire shape). */
export const ReceiverExportFileSchema = z.strictObject({
  v: z.literal(1),
  epk: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  iv: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  ct: z.string().regex(/^[A-Za-z0-9_-]{1,4096}$/),
});

/** POST /platform/providers/:id/receiver */
export const ReceiverImportRequestSchema = z.strictObject({
  sessionId: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
  exportFile: ReceiverExportFileSchema,
});
export type ReceiverImportRequest = z.infer<typeof ReceiverImportRequestSchema>;

export const ReceiverResponseSchema = z.strictObject({ walletAddress: SolanaAddressSchema, shieldedAddress: ShieldedAddressSchema });
export type ReceiverResponse = z.infer<typeof ReceiverResponseSchema>;

// Routes

/** The wire form of a stored draft (RouteDraft in platform-routes.ts). */
export const RouteDraftViewSchema = z.strictObject({
  key: RouteKeySchema,
  method: HttpMethodSchema,
  path: z.string(),
  price: BaseUnitsStringSchema,
  asset: z.literal("USDC"),
  description: z.string(),
  input: jsonObject.nullable(),
  output: jsonObject.nullable(),
});

export const RouteVersionSchema = z.strictObject({
  id: UlidSchema,
  routeId: RouteIdSchema,
  version: z.number().int().min(1),
  method: HttpMethodSchema,
  path: z.string(),
  price: BaseUnitsStringSchema,
  asset: z.literal("USDC"),
  description: z.string(),
  input: jsonObject.nullable(),
  output: jsonObject.nullable(),
  createdAt: IsoDateTimeSchema,
});
export type RouteVersionView = z.infer<typeof RouteVersionSchema>;

export const RouteSchema = z.strictObject({
  id: RouteIdSchema,
  providerId: UlidSchema,
  key: RouteKeySchema,
  draft: RouteDraftViewSchema.nullable(),
  pending: RouteVersionSchema.nullable(),
  live: RouteVersionSchema.nullable(),
  reviewNote: z.string().nullable(),
  disabled: z.boolean(),
  updatedAt: IsoDateTimeSchema,
});
export type RouteView = z.infer<typeof RouteSchema>;

export const RouteListResponseSchema = z.strictObject({ routes: z.array(RouteSchema) });

/** POST /platform/routes/import. `contract` is parsed with routeContractSchema(bounds) in the handler. */
export const RouteImportRequestSchema = z.strictObject({ providerId: UlidSchema, contract: z.unknown() });
export type RouteImportRequest = z.infer<typeof RouteImportRequestSchema>;

/** Route keys per outcome. notInFile lists keys the provider has that the file omits; they are left untouched. */
export const RouteImportResponseSchema = z.strictObject({
  created: z.array(RouteKeySchema),
  drafted: z.array(RouteKeySchema),
  unchanged: z.array(RouteKeySchema),
  notInFile: z.array(RouteKeySchema),
});
export type RouteImportResponse = z.infer<typeof RouteImportResponseSchema>;

/** POST /platform/routes/:routeId/submit and POST /platform/providers/:id/routes/submit */
export const SubmitResponseSchema = z.strictObject({
  results: z.array(
    z.strictObject({
      routeId: RouteIdSchema,
      outcome: z.enum(["submitted", "unchanged"]),
      versionId: UlidSchema.nullable(), // the new pending version when submitted
    }),
  ),
});
export type SubmitResponse = z.infer<typeof SubmitResponseSchema>;

// Admin

/** POST /platform/admin/challenge. The challenge is the x-px402-nonce of the next admin action, within 60 s, once. */
export const AdminChallengeResponseSchema = z.strictObject({
  challenge: z.string().regex(/^[A-Za-z0-9_-]{22,64}$/),
  expiresAt: IsoDateTimeSchema,
});
export type AdminChallengeResponse = z.infer<typeof AdminChallengeResponseSchema>;

/** GET /platform/admin/queue */
export const AdminQueueResponseSchema = z.strictObject({
  orgs: z.array(OrgSchema),
  providers: z.array(ProviderSchema),
  routeVersions: z.array(
    z.strictObject({
      route: RouteSchema,
      version: RouteVersionSchema, // the pending version under review
      live: RouteVersionSchema.nullable(), // what it would replace
    }),
  ),
});
export type AdminQueueResponse = z.infer<typeof AdminQueueResponseSchema>;

/**
 * GET /platform/admin/subjects: what an admin can suspend or restore. Approved and suspended orgs and providers, most
 * recently changed first, and every route with a live version, disabled ones included, by provider slug and key. Each
 * list is capped at ADMIN_SUBJECTS_LIMIT; a full list means there may be more.
 */
export const AdminSubjectsResponseSchema = z.strictObject({
  orgs: z.array(OrgSchema),
  providers: z.array(ProviderSchema),
  routes: z.array(RouteSchema),
});
export type AdminSubjectsResponse = z.infer<typeof AdminSubjectsResponseSchema>;
export const ADMIN_SUBJECTS_LIMIT = 500;

/** Body of every admin action. The handler requires a reason for reject and suspend (orgs_reason_ck, providers_reason_ck). */
export const AdminReasonRequestSchema = z.strictObject({ reason: z.string().trim().min(1).max(500).optional() });
export type AdminReasonRequest = z.infer<typeof AdminReasonRequestSchema>;

/**
 * Body of POST /platform/admin/providers/:id/approve: the domainId and upstreamUrl the admin reviewed, copied from the
 * queue. Approval applies only while the provider still has exactly these, so an owner's edit made after the queue was
 * read is never recorded as the reviewed upstream (STATE_CONFLICT; reload the queue). Null for a builtin provider.
 */
export const AdminProviderApproveRequestSchema = AdminReasonRequestSchema.extend({
  domainId: UlidSchema.nullable(),
  upstreamUrl: z.string().max(2048).nullable(),
});
export type AdminProviderApproveRequest = z.infer<typeof AdminProviderApproveRequestSchema>;

export const AdminActionResponseSchema = z.strictObject({
  subjectType: z.enum(["org", "provider", "route_version", "route"]),
  subjectId: z.string(),
  /** The subject's state after the action: an org or provider status, or live, rejected, disabled or enabled. */
  status: z.enum(["pending", "approved", "rejected", "suspended", "live", "disabled", "enabled"]),
});
export type AdminActionResponse = z.infer<typeof AdminActionResponseSchema>;

// Public catalog and discovery

export const CatalogRouteViewSchema = z.strictObject({
  key: RouteKeySchema,
  method: HttpMethodSchema,
  path: z.string(),
  price: BaseUnitsStringSchema,
  asset: z.literal("USDC"),
  mint: SolanaAddressSchema,
  description: z.string(),
  input: jsonObject.nullable(),
  output: jsonObject.nullable(),
});

/** GET /platform/catalog */
export const CatalogResponseSchema = z.strictObject({
  generatedAt: IsoDateTimeSchema,
  providers: z.array(
    z.strictObject({
      slug: z.string(),
      name: z.string(),
      description: z.string(),
      origin: z.url(),
      routes: z.array(CatalogRouteViewSchema),
    }),
  ),
});
export type CatalogResponse = z.infer<typeof CatalogResponseSchema>;

/** GET /platform/discovery/resources */
export const DiscoveryQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});
export type DiscoveryQuery = z.infer<typeof DiscoveryQuerySchema>;

/** A 402 accept entry without the per-challenge fields (nonce, issuedAt, expiresAt): requirementsTemplate's output. */
export const RequirementsTemplateSchema = z.strictObject({
  scheme: z.literal(PRIVATE_TRANSFER_SCHEME),
  network: X402NetworkSchema,
  amount: BaseUnitsStringSchema,
  asset: SolanaAddressSchema,
  payTo: SolanaAddressSchema,
  maxTimeoutSeconds: z.number().int().positive(),
  extra: z.strictObject({
    routeId: RouteIdSchema,
    receiverShieldedAddress: ShieldedAddressSchema,
    ringsProgramId: SolanaAddressSchema,
    bindingMode: BindingModeSchema,
    claimDomain: z.literal(CLAIM_DOMAIN),
  }),
});
export type RequirementsTemplate = z.infer<typeof RequirementsTemplateSchema>;

export const DiscoveryItemSchema = z.strictObject({
  resource: z.url(),
  type: z.literal("http"),
  x402Version: z.literal(X402_VERSION),
  accepts: z.array(RequirementsTemplateSchema),
  lastUpdated: IsoDateTimeSchema,
  extensions: z.strictObject({
    bazaar: z.strictObject({
      info: z.strictObject({
        input: z.strictObject({ type: z.literal("http"), method: HttpMethodSchema }),
        output: z.strictObject({ type: z.literal("json") }),
      }),
      schema: jsonObject,
    }),
  }),
});

export const DiscoveryResponseSchema = z.strictObject({
  x402Version: z.literal(X402_VERSION),
  items: z.array(DiscoveryItemSchema),
  pagination: z.strictObject({ limit: z.number().int().min(1).max(100), offset: count, total: count }),
});
export type DiscoveryResponse = z.infer<typeof DiscoveryResponseSchema>;

// Invite codes (0010)

export const INVITE_STATUS_VALUES = ["open", "used", "revoked", "expired"] as const;

const InviteCodePlainSchema = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/);

export const InviteSchema = z.strictObject({
  id: UlidSchema,
  status: z.enum(INVITE_STATUS_VALUES),
  createdAt: IsoDateTimeSchema,
  expiresAt: IsoDateTimeSchema,
  redeemedAt: IsoDateTimeSchema.nullable(),
  /** Present while the code is still open and was made after 0011; null once used, revoked, or from before plaintext was kept. */
  code: InviteCodePlainSchema.nullable(),
});
export type InviteView = z.infer<typeof InviteSchema>;

/** GET /platform/invites: the caller's own codes, newest first, and how many more they may make. */
export const InvitesResponseSchema = z.strictObject({
  invites: z.array(InviteSchema),
  /** Codes held that count against the limit (every one not revoked), and the limit. */
  allowance: z.strictObject({ held: count, limit: count }),
});
export type InvitesResponse = z.infer<typeof InvitesResponseSchema>;

/** POST /platform/invites (empty body): returns the new code; open codes also keep it for later GET /invites. */
export const CreateInviteResponseSchema = z.strictObject({
  invite: InviteSchema,
  code: InviteCodePlainSchema,
});
export type CreateInviteResponse = z.infer<typeof CreateInviteResponseSchema>;

/**
 * POST /platform/invites/check (public, rate-limited): the join form asks before Turnkey creates a sub-org. Does not
 * spend the code; the first POST /me still redeems it.
 */
export const InviteCheckRequestSchema = z.strictObject({
  code: z.string().min(1).max(40),
});
export type InviteCheckRequest = z.infer<typeof InviteCheckRequestSchema>;

export const InviteCheckResponseSchema = z.strictObject({
  ok: z.literal(true),
});
export type InviteCheckResponse = z.infer<typeof InviteCheckResponseSchema>;

/** One platform user as the invite tree shows them. No email: the server stores none. */
export const AdminInviteUserSchema = z.strictObject({
  id: UlidSchema,
  turnkeySubOrgId: z.string().uuid(),
  createdAt: IsoDateTimeSchema,
  isAdmin: z.boolean(),
  /** Null when the operator has never written an access.accounts row for them (defaults apply). */
  accountStatus: z.enum(["active", "blocked"]).nullable(),
});
export type AdminInviteUserView = z.infer<typeof AdminInviteUserSchema>;

export type AdminInviteCodeView = {
  readonly id: string;
  readonly status: (typeof INVITE_STATUS_VALUES)[number];
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly redeemedAt: string | null;
  readonly redeemed: AdminInviteNodeView | null;
};

export type AdminInviteNodeView = {
  readonly user: AdminInviteUserView;
  /** The code that admitted this user, or null for a root (operator mint or pre-invite account). */
  readonly admittedByCodeId: string | null;
  readonly invites: readonly AdminInviteCodeView[];
};

/**
 * One invite code in the admin tree. The plaintext is never returned here: only who made it and who used it. Nested
 * under the redeemer when the code was used.
 */
export const AdminInviteCodeSchema: z.ZodType<AdminInviteCodeView> = z.lazy(() =>
  z.strictObject({
    id: UlidSchema,
    status: z.enum(INVITE_STATUS_VALUES),
    createdAt: IsoDateTimeSchema,
    expiresAt: IsoDateTimeSchema,
    redeemedAt: IsoDateTimeSchema.nullable(),
    redeemed: AdminInviteNodeSchema.nullable(),
  }),
);

/** A user and the codes they issued; each used code nests the person who joined. */
export const AdminInviteNodeSchema: z.ZodType<AdminInviteNodeView> = z.lazy(() =>
  z.strictObject({
    user: AdminInviteUserSchema,
    admittedByCodeId: UlidSchema.nullable(),
    invites: z.array(AdminInviteCodeSchema),
  }),
);

/** GET /platform/admin/invites: the full who-invited-whom tree, plus operator-minted codes. */
export const AdminInvitesResponseSchema = z.strictObject({
  roots: z.array(AdminInviteNodeSchema),
  operatorCodes: z.array(AdminInviteCodeSchema),
});
export type AdminInvitesResponse = z.infer<typeof AdminInvitesResponseSchema>;
