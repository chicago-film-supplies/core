/**
 * @cfs/core/schemas
 *
 * Zod schemas for CFS Firestore collections.
 * Each schema exports: Zod schema, interface type, and input schemas.
 */
export {
  ACTIVITY_FEED_PERMISSIONS,
  ACTIVITY_READ_PERMISSION_BY_COLLECTION,
  activityReadPermission,
  type ActivityPermissionSubject,
  activityFeedPermissionsFor,
  ActivitySchema,
  ActivitySubject,
  ActivityChange,
  ActivitySubjectCollectionEnum,
  ActivityOperationEnum,
  ActorKindEnum,
  type Activity,
  type ActivitySubjectType,
  type ActivityChangeType,
  type ActivitySubjectCollection,
  type ActivityOperation,
  type ActorKind,
} from "./activity.ts";

export {
  FEED_ACTION_IDS,
  FEED_ACTIONS,
  FEED_MAX_DOCUMENTS,
  FEED_MAX_PARTS,
  FEED_READ_PERMISSION_BY_COLLECTION,
  FEED_REPAIR_ACTION,
  FEED_SUBJECT_COLLECTIONS,
  FeedAbout,
  FeedActionEnum,
  FeedActor,
  feedAboutKeys,
  FeedDocument,
  FeedEntrySchema,
  FeedFailureReasonEnum,
  FeedPart,
  FeedPartOperationEnum,
  FeedRecording,
  FeedSubjectCollectionEnum,
  feedSubjectOf,
  type FeedAboutType,
  type FeedAction,
  type FeedActionDefinition,
  type FeedActorType,
  type FeedDocumentType,
  type FeedEntry,
  type FeedFailureReason,
  type FeedPartOperation,
  type FeedPartType,
  type FeedRecordingType,
  type FeedSubjectCollection,
} from "./feed.ts";

// The priced grains' shared tax levers (api-cloudrun#993). `LineItemCore` itself
// stays internal to the grains; these are exported because the order → invoice
// projection in `utils/invoices.ts` copies them by key.
export {
  LEDGER_POSTING_FIELDS,
  LedgerPostingCore,
  LINE_TAX_FIELDS,
  ReceivableLedgerAccount,
  LineTaxCore,
} from "./_items.ts";
export { BILLING_ROW_CELLS, type BillingRowKey, CreditRowCore } from "./billing-row.ts";
export {
  type BillingCollection,
  type CreditCollection,
  type DocumentRole,
  LINE_KINDS,
  type LineCustody,
  type LineKind,
  type PostingClass,
  type PostingRole,
  SHARED_LINE_TYPES,
  type SharedLineType,
  type Side,
  SIDE_COLLECTIONS,
  SIDE_CONTRACTS,
  SIDE_OF_COLLECTION,
  type SideCollections,
  type SidedCollection,
  type SettlementReasonCells,
  type SettlementReasons,
  CREDIT_STATES_AMOUNT,
  SETTLEMENT_REASON_CELLS,
  type XeroLineMoney,
  type SideContract,
  type SideTax,
  SIDES,
} from "./side.ts";

export {
  chainIndex,
  type ChainStage,
  CUSTODY_LADDERS,
  CUSTODY_STAGES,
  type CustodyLadder,
  type CustodyLadders,
  type CustodyStage,
  CustodyStageEnum,
  INBOUND_STAGE_LABELS,
  INITIATOR_DERIVATION,
  type InitiatorDerivationCase,
  type InitiatorDerivationRule,
  CUSTODY_SECTIONS,
  CUSTODY_SERVICE_SECTIONS,
  CUSTODY_WORK_SECTIONS,
  type CustodySection,
  type CustodyServiceSection,
  type CustodyWorkSection,
  type LadderSectionId,
  INITIATOR_COMPUTED_STATUSES,
  INITIATOR_CREATE_STATUSES,
  INITIATOR_STATUSES,
  INITIATOR_USER_STATUSES,
  type InitiatorComputedStatus,
  type InitiatorCreateStatus,
  type InitiatorStatus,
  type InitiatorStatusTraits,
  type InitiatorUserStatus,
  initiatorStatusTransitions,
  isValidInitiatorStatusTransition,
  isChainStage,
  LADDER_CHAIN,
  type LadderStatusTraits,
  type LineTypeEntry,
  OFF_CHAIN_STAGES,
  type OffChainStage,
  OUTBOUND_STAGE_LABELS,
  type OwnershipEdge,
  PLAN_STAGES,
  stageCloses,
  type StageEntry,
  stageIsHistory,
  unitsPastPlan,
  stageBlocksCancel,
  stageLive,
  stageOwned,
} from "./custody-ladders.ts";

export {
  CUSTODY_TRANSITION_IDS,
  CUSTODY_TRANSITIONS,
  type CustodyTransition,
  type CustodyTransitionId,
  INBOUND_TRANSITION_IDS,
  type InboundTransitionId,
  hireTransitionFor,
  inverseTransition,
  RETURN_TO_SUPPLIER_TRANSITIONS,
  isLadderTransition,
  isLadderTransitionId,
  type LadderTransition,
  type LadderTransitionId,
  MOVEMENT_TWINS,
  type MovementTwin,
  OUTBOUND_TRANSITION_IDS,
  type OutboundTransitionId,
  type TransitionArm,
  type TransitionNotApplicable,
  type TransitionServiceAxis,
  type TransitionWireExtra,
  transitionSlot,
} from "./custody-transitions.ts";

export {
  BASIS_SOURCES,
  type BasisSource,
  checkMovementMoneyFacts,
  DECREASE_OFFSETS,
  type DecreaseOffset,
  isMovementKindCode,
  MOVEMENT_KIND_CODES,
  MOVEMENT_KINDS,
  MOVEMENT_OWNERSHIPS,
  type MovementKind,
  type MovementKindCode,
  type MovementMoneyFacts,
  type MovementMoneyFactIssue,
  movementMoneyFacts,
  type MovementOwnership,
  POSTING_DOCUMENTS,
  type PostingDocument,
  type StockProductType,
  MOVEMENT_KIND_UNDOES,
  movementKindCodeOf,
  movementKindLadder,
} from "./movement-kinds.ts";

export {
  type ChosenSideDifference,
  isSideDifference,
  KEPT_SEPARATE,
  KEPT_SEPARATE_IDS,
  type KeptSeparateId,
  type Sided,
  type SidedBaselineKey,
  sidedBaselineKeys,
  type SidedCell,
  type SidedDiffer,
  type SidedOnly,
  type SidedSame,
  sidedValue,
  sidedView,
  type SidedView,
  type SideDifference,
  type SideDifferenceKind,
  type SideGap,
} from "./sided.ts";

export {
  ContactSchema,
  ContactOrganization,
  CreateContactInput,
  UpdateContactInput,
  type Contact,
  type ContactOrganizationType,
  type CreateContactInputType,
  type UpdateContactInputType,
} from "./contact.ts";

export {
  OrganizationSchema,
  OrganizationContact,
  CreateOrganizationInput,
  UpdateOrganizationInput,
  NewContactInput,
  type Organization,
  type OrganizationContactType,
  type CreateOrganizationInputType,
  type UpdateOrganizationInputType,
  type NewContactInputType,
  type OrganizationMergePreview,
  type OrganizationMergePreviewNode,
  type OrganizationMergeResult,
  type OrganizationMergeRoleGain,
} from "./organization.ts";

export {
  UserSchema,
  CreateUserInput,
  UpdateUserInput,
  // Exported so a consumer can DERIVE prefs fixtures from the schema rather
  // than hand-writing them (api-cloudrun#472). Hand-written prefs scaffolding
  // drifts on every schema change, and both objects are `z.strictObject`, so
  // the drift surfaces as an unrelated test failure rather than as a message
  // about prefs.
  FirestoreDisplayPrefsSchema,
  TypesenseDisplayPrefsSchema,
  type User,
  type DisplaySort,
  type FirestoreDisplayPrefs,
  type TypesenseDisplayPrefs,
  type CreateUserInputType,
  type UpdateUserInputType,
  RoleWindow,
  type RoleWindowType,
  OrganizationRoleEntry,
  type OrganizationRoleEntryType,
  MAX_ORGANIZATION_ROLES,
  roleHistoryIssues,
} from "./user.ts";

export {
  InviteSchema,
  CreateInviteInput,
  AcceptInviteInput,
  type Invite,
  type CreateInviteInputType,
  type AcceptInviteInputType,
} from "./invite.ts";

export {
  typesenseDisplayDefaults,
  getTypesenseDisplayDefaults,
  type FirestoreDisplayDefaults,
} from "./display-defaults.ts";

export type { GroupByAxis } from "./typesense/types.ts";

export { getInitialValues } from "./initial.ts";

export {
  unwrapZod,
  unwrapNonArray,
  resolveZodField,
  getNodeMeta,
  resolveFieldMeta,
  isDateField,
  isDateLikeNode,
  isIntegerSafeLeaf,
  enumValues,
  getServerSortableColumns,
  collectLeafPaths,
  collectDisplayColumns,
} from "./zod-walk.ts";

export type {
  CollectDisplayColumnsResult,
  CollectLeafPathsResult,
  DisplayColumn,
  LeafPath,
} from "./zod-walk.ts";

export {
  MAX_PREVIEW_ORGANIZATIONS,
  SESSION_METHODS,
  SessionMethodEnum,
  SessionSchema,
  type Session,
  type SessionMethod,
} from "./session.ts";

export {
  AuthAttemptSchema,
  EMAIL_CODE_MAX_TRIES,
  EMAIL_CODE_PURPOSES,
  EmailCodePurposeEnum,
  IDENTITY_CHECK_ACTIONS,
  IdentityCheckActionEnum,
  PASSKEY_CHALLENGE_PURPOSES,
  PasskeyChallengePurposeEnum,
  SECOND_FACTOR_KINDS,
  SecondFactorKindEnum,
  SIGN_IN_FIRST_STEPS,
  SignInFirstStepEnum,
  type AuthAttempt,
  type EmailCodeAttempt,
  type EmailCodePurpose,
  type IdentityCheckAction,
  type IdentityCheckAttempt,
  type KnownDeviceAttempt,
  type PasskeyChallengeAttempt,
  type PasskeyChallengePurpose,
  type SecondFactorKind,
  type SignInAttempt,
  type SignInFirstStep,
  type TotpSetupAttempt,
} from "./auth-attempt.ts";

export {
  FinishPasskeyRegistrationInput,
  FinishPasskeySignInInput,
  MAX_PASSKEYS,
  PasskeyAuthenticationResponseSchema,
  PasskeyRegistrationResponseSchema,
  PasskeyRowSchema,
  PasskeySchema,
  PasskeysResponseSchema,
  UpdatePasskeyInput,
  type FinishPasskeyRegistrationInputType,
  type FinishPasskeySignInInputType,
  type Passkey,
  type PasskeyAuthenticationResponse,
  type PasskeyRegistrationResponse,
  type PasskeyRow,
  type PasskeysResponse,
  type UpdatePasskeyInputType,
} from "./passkey.ts";

export {
  EmailVerificationSchema,
  type EmailVerification,
} from "./email-verification.ts";

export {
  UserCredentialsSchema,
  type UserCredentials,
} from "./user-credentials.ts";

export {
  ClearFactorsResponseSchema,
  EncryptedSecretSchema,
  RECOVERY_CODE_COUNT,
  RecoveryCodesResponseSchema,
  SECOND_FACTOR_MAX_FAILURES,
  TotpSetupResponseSchema,
  TotpStatusResponseSchema,
  UserFactorsSchema,
  type ClearFactorsResponse,
  type EncryptedSecret,
  type RecoveryCodesResponse,
  type StoredRecoveryCode,
  type TotpFactor,
  type TotpSetupResponse,
  type TotpStatusResponse,
  type UserFactors,
} from "./user-factors.ts";

export {
  RateLimitSchema,
  type RateLimit,
} from "./rate-limit.ts";

export {
  XeroBudgetSchema,
  type XeroBudget,
  type XeroResetsAtSource,
  type XeroThrottleResetsAtSource,
} from "./xero-budget.ts";

export {
  XERO_ATTACHMENT_REFUSALS,
  XERO_ATTACHMENT_STATUSES,
  XeroAttachmentRefusalEnum,
  XeroAttachmentSchema,
  XeroAttachmentStatusEnum,
  xeroAttachmentUid,
  type XeroAttachment,
  type XeroAttachmentRefusal,
  type XeroAttachmentStatus,
} from "./xero-attachment.ts";

export {
  XeroSyncStateSchema,
  type XeroSyncState,
} from "./xero-sync-state.ts";

export {
  OrderSchema,
  CreateOrderInput,
  UpdateOrderInput,
  ExtendRentalInput,
  UndoRentalExtensionInput,
  OrderDates,
  ChargeWindow,
  ChargeWindowInput,
  type ChargeWindowType,
  type ChargeWindowInputType,
  Destination,
  DestinationEndpoint,
  DestinationContact,
  DocDestination,
  DocDestinationEndpoint,
  DocDestinationEndpointInput,
  DocDestinationContact,
  OrderItem,
  OrderItemLine,
  OrderItemDestination,
  OrderItemGroup,
  OrderDocDestinationItem,
  OrderDocGroupItem,
  OrderDocLineItem,
  OrderDocItemPrice,
  ItemPrice,
  PriceModifier,
  TaxRef,
  Discount,
  DiscountInput,
  type Order,
  type CreateOrderInputType,
  type UpdateOrderInputType,
  type ExtendRentalInputType,
  type UndoRentalExtensionInputType,
  type ExtendRentalLineType,
  type OrderDatesType,
  type DestinationType,
  type DestinationEndpointType,
  type DestinationContactType,
  type DocDestinationType,
  type PairCoreType,
  // The exchange vocabulary. Exported here because two api-cloudrun call sites
  // reached for the `@cfs/core/schemas/order` subpath to get it — a closed
  // vocabulary that is awkward to import is one that gets respelled by hand.
  EXCHANGE_DISPOSITIONS,
  ExchangeDispositionEnum,
  type ExchangeDispositionType,
  DestinationExchange,
  type DestinationExchangeType,
  type DocDestinationEndpointType,
  type DocDestinationContactType,
  type OrderItemType,
  type OrderItemLineType,
  type OrderItemDestinationType,
  type OrderItemGroupType,
  type ItemPriceType,
  type PriceModifierType,
  type TaxRefType,
  type DiscountType,
  type DiscountInputType,
  type InitiatorTotalsType,
  type OrderDocTotalsType,
  OrderDocDates,
  OrderDocItem,
  type OrderDocDatesType,
  type OrderDocItemType,
  type OrderDocItemPriceType,
  type OrderDocLineItemType,
  type OrderDocGroupItemType,
  type OrderDocDestinationItemType,
  isLineItem,
  isFulfillableItem,
  type ConsolidatedItemType,
  type GroupPathType,
  ORDER_STATUSES,
  type OrderStatusType,
  BILLABLE_ORDER_STATUSES,
  BOOKS_NOTHING_ORDER_STATUSES,
  CARD_BEARING_ORDER_STATUSES,
  ORDER_STATUS_ALLOCATES_STOCK,
  ORDER_STATUS_AS_BOOKING_STATUS,
  ORDER_STATUS_TRAITS,
  type OrderStatusTraits,
  REPRICEABLE_ORDER_STATUSES,
  TERMINAL_ORDER_STATUSES,
  type PlaceablePair,
  checkDestinationJoin,
  destinationJoinViolations,
  exchangedForViolations,
  billingExchangedForViolations,
  withRowSourcePath,
  takeBackReasonsFor,
  type ExchangedForViolation,
  type DestinationJoinViolation,
  checkCollectionLegs,
  checkMixedBookingGrains,
  mixedBookingGrains,
  type MixedBookingGrain,
  checkLeadingDivider,
  leadingDividerViolations,
  type LeadingDividerGrain,
  type LeadingDividerViolation,
  hasCollectionLine,
  isCollectionLineType,
  unplacedEndpoints,
  UNPLACED_STATUSES,
  type UnplacedEndpoint,
} from "./order.ts";

export {
  deriveEndpointMirrors,
  type EndpointMirrorEndpoint,
  type EndpointMirrorPair,
  type EndpointMirrors,
} from "./_endpoint-mirrors.ts";

export {
  FulfillmentSchema,
  FulfillmentItem,
  FulfillmentLineItem,
  FulfillmentDestinationItem,
  FulfillmentGroupItem,
  // 🔴 On the BARREL, not merely exported from `fulfillment.ts`. That is the
  // whole of core#90: the point is to replace four hand-written copies in three
  // repos, and every one of them imports `@cfs/core/schemas`. It shipped absent
  // from here in beta.388 — `deno check`, `check:declarations` and the suite were
  // all green, exactly as this barrel's own docblock warns, and only a probe of
  // the PUBLISHED tarball found it. Its two siblings `isLineItem` and
  // `isInvoiceLineItem` were already here; the asymmetry is what the new arm in
  // `tests/item-shape-parity.test.ts` now refuses.
  isFulfillmentLineItem,
  // The grain's first INPUT schemas (core#97). Same barrel duty as the guard
  // above and for the same reason: `api-cloudrun`'s picker route is the only
  // consumer and it imports `@cfs/core/schemas`, so an omission here ships a
  // route that silently keeps validating its body against the DOCUMENT schema —
  // which is exactly the state these replace.
  FulfillmentItemInputLine,
  UpdateFulfillmentItemsInput,
  type Fulfillment,
  type FulfillmentItemType,
  type FulfillmentLineItemType,
  type FulfillmentDestinationItemType,
  type FulfillmentGroupItemType,
  type FulfillmentItemInputLineType,
  type UpdateFulfillmentItemsInputType,
  type FulfillmentPairInputType,
  UpdateFulfillmentDestinationsInput,
  type UpdateFulfillmentDestinationsInputType,
} from "./fulfillment.ts";

export {
  LoginInput,
  RegisterInput,
  EmailInput,
  CompleteRegistrationInput,
  ClaimContactInput,
  EMAIL_CODE_ALPHABET,
  EMAIL_CODE_LENGTH,
  normalizeEmailCode,
  FinishPasswordResetInput,
  FinishEmailChangeInput,
  ChangePasswordInput,
  IdentityCheckInput,
  RECOVERY_CODE_LENGTH,
  formatRecoveryCode,
  SecondStepInput,
  ConfirmTotpInput,
  StartFactorInput,
  type LoginInputType,
  type RegisterInputType,
  type EmailInputType,
  type CompleteRegistrationInputType,
  type ClaimContactInputType,
  type FinishPasswordResetInputType,
  type FinishEmailChangeInputType,
  type ChangePasswordInputType,
  type IdentityCheckInputType,
  type SecondStepInputType,
  type ConfirmTotpInputType,
  type StartFactorInputType,
} from "./auth.ts";

export {
  Address,
  Coordinates,
  docRefKey,
  docRefKeys,
  DocRef,
  DocRefInput,
  DocSource,
  Email,
  EmailAddressInput,
  normalizeEmail,
  NewPassword,
  Phone,
  AlternateName,
  alternateNameIssues,
  foldPersonName,
  MAX_ALTERNATE_NAMES,
  withoutOwnName,
  FirestoreTimestamp,
  timestampInstant,
  TimestampFields,
  SubstitutedForEntry,
  type SubstitutedForEntryType,
  SubstitutedForList,
  OutOfServiceEntry,
  type OutOfServiceEntryType,
  OutOfServiceList,
  BilledOutOfServiceList,
  BillingLineRef,
  type BillingLineRefType,
  BillingLineRefList,
  checkCreditRole,
  checkDueDate,
  isDueBeforeDate,
  type CreditRoleCarrier,
  type DueDateCarrier,
  type OutOfServiceLinkCarrier,
  outOfServiceEntries,
  billsOutOfService,
  outOfServiceLinkIssues,
  ExchangedForEntry,
  type ExchangedForEntryType,
  ExchangedForList,
  exchangedForKey,
  exchangedForOf,
  UidNameRef,
  ORG_LEVELS,
  OrgPath,
  OrgPathNode,
  orgPathLevelIssue,
  type OrgLevel,
  type OrgPathLevelIssue,
  type OrgPathNodeType,
  ActorRef,
  InitiatorRef,
  ActorRefInput,
  type ActorRefInputType,
  InitiatorRefInput,
  NamePartsFields,
  NamePartsFieldsInput,
  NamePartsFieldsPartial,
  NamePartsFieldsPatch,
  NameField,
  deriveName,
  ProductTypeEnum,
  StockMethodEnum,
  JURISDICTIONS,
  JurisdictionEnum,
  TAX_JURISDICTIONS,
  TaxJurisdictionEnum,
  PRE_TAX_ITEM_TYPES,
  PreTaxItemTypeEnum,
  buildSupplierSnapshot,
  DocumentOrganizationSnapshot,
  SupplierSnapshot,
  SupplierSnapshotInput,
  toRegionCode,
  toUsStateCode,
  isIllinoisPostcode,
  usState,
  InclusionTypeEnum,
  ComponentTypeEnum,
  COA_ASSET_CODES,
  COA_EXPENSED_ASSET_CODES,
  type COAExpensedAssetType,
  COAAssetEnum,
  InvoiceStatusEnum,
  OOSReasonEnum,
  OOS_FLAG_REASONS,
  RateTypeEnum,
  RATE_UNIT_META,
  DocItemTypeEnum,
  DocLineItemTypeEnum,
  DEFAULT_REVENUE_ACCOUNTS,
  DOC_LINE_ITEM_TYPES,
  ItemTypeEnum,
  ITEM_CONTRACTS,
  itemContract,
  checkItemContract,
  checkItemPriceFormula,
  checkLinePrice,
  checkLinePriceInput,
  isLineItemType,
  isDividerItemType,
  isFulfillableItemType,
  isSubstitutableItemType,
  // The ARRAY-level `zero_priced` refinement and its two halves (core#100).
  // ⚠️ Listed here BY HAND, like everything else on this barrel — a symbol in
  // `schemas/common.ts` is unreachable as `@cfs/core/schemas` until it appears in
  // this list, and `check`, `check:declarations` and the suite are all green on
  // the omission. `utils/orders.ts` imports the first of these, so this repo
  // would have caught it; a consumer-only symbol would not have been.
  checkZeroPricedComponents,
  checkZeroQuantityComponents,
  zeroQuantityComponents,
  zeroPricedFlaggedNonComponents,
  zeroPricedUnstatedComponents,
  type ZeroPricedComponentFinding,
  type ZeroPricedItemLike,
  // The one per-line `zero_priced` money rule, both sides (api-cloudrun#1598).
  zeroPricedChargeIssue,
  type ZeroPricedChargeIssue,
  type ZeroPricedChargeLike,
  FULFILLMENT_LINE_ITEM_TYPES,
  SUBSTITUTABLE_ITEM_TYPES,
  CfsSourceCollectionEnum,
  CFS_SOURCE_COLLECTIONS,
  SettlementTypeEnum,
  SettlementReasonEnum,
  SETTLEMENT_CONTRACTS,
  settlementContract,
  getSettlementMultiplier,
  type AddressType,
  type CounterpartySnapshotType,
  type DocumentOrganizationSnapshotType,
  type SupplierSnapshotType,
  type CfsSourceCollectionType,
  type CoordinatesType,
  type DocRefType,
  type DocSourceType,
  type FirestoreTimestampType,
  type FirestoreTimestampValue,
  type FirestoreFieldValue,
  type UidNameRefType,
  type ActorClientType,
  type ActorRefType,
  type InitiatorRefType,
  type NameParts,
  type NamePartsInput,
  type PartialNameParts,
  type PatchNameParts,
  type ProductTypeType,
  type StockMethodType,
  type JurisdictionType,
  type TaxJurisdictionType,
  type InclusionTypeType,
  type ComponentTypeType,
  type COAAssetType,
  type OOSReasonType,
  type OOSFlagReasonType,
  type RateType,
  type DocItemTypeType,
  type DocLineItemTypeType,
  type ItemTypeType,
  type ItemContract,
  type FulfillableItemType,
  type SubstitutableItemType,
  type PreTaxItemType,
  type FromTotalItemType,
  type DividerItemType,
  type SettlementTypeType,
  type SettlementReasonType,
  type SettlementContract,
  StoreBreakdownEntrySchema,
  StoreBreakdownLocationSchema,
  type StoreBreakdownEntry,
  type StoreBreakdownLocation,
  type StoreEntryBase,
  type StoreLocationBase,
  LOCATION_ROLES,
  LocationRoleEnum,
  locationRole,
  type LocationRoleType,
  // Identifier validators (defined in _uid.ts, re-exported via common.ts)
  FIRESTORE_TIMESTAMP_META,
  FileId,
  XeroAttachmentId,
  NUMBERED_FILE_KINDS,
  NumberedFileId,
  type NumberedFileKind,
  FirestoreId,
  ItemUid,
  isProductShapedUid,
  BookedProductUid,
  isCustomItemUid,
  BookingId,
  AnyUid,
  CardId,
  EventCardId,
  ListId,
  // No consumer imports this today — exported anyway so the set of identifier
  // validators has NO exceptions, which is what lets the barrel-reachability
  // guard in `tests/_uid.test.ts` be a plain "every one" rather than a list with
  // an allowlist beside it. An allowlist is the thing that rots.
  MovementId,
  OutOfServiceId,
  RoleId,
  ROLE_REF_META,
  SEEDED_ROLE_NAMES,
  type SeededRoleName,
  ThreadId,
  UnitId,
  XeroId,
} from "./common.ts";

export {
  // Generic envelope (OpenAPI-only)
  LogRecordSchema,
  type LogRecord,
  // Shared envelope primitives
  LogLevelEnum,
  type BaseLogFields,
  type LogLevelType,
  type Via,
  ViaEnum,
  type PiiClassification,
  // Typed archetype arms (Phase 0: ~10; more added by big-bang migration)
  PropagationLogRecordSchema,
  TransactionLogRecordSchema,
  ClientLogEntrySchema,
  ClientLogBatchSchema,
  RequestLogRecordSchema,
  DmarcAggregateLogRecordSchema,
  SyncErrorLogRecordSchema,
  ValidationErrorLogRecordSchema,
  EmailSendFailedLogRecordSchema,
  EmailSentLogRecordSchema,
  OAuthRefreshLogRecordSchema,
  type PropagationLogRecord,
  type PropagationModeType,
  type PropagationStatusType,
  type TransactionLogRecord,
  type TransactionStatusType,
  type ClientLogEntry,
  type ClientLogBatch,
  type ClientAppType,
  type RequestLogRecord,
  type DmarcAggregateLogRecord,
  type SyncErrorLogRecord,
  type ValidationErrorLogRecord,
  type ValidationIssue,
  type EmailSendFailedLogRecord,
  type EmailSentLogRecord,
  type OAuthRefreshLogRecord,
  // Discriminated union + msg→schema registry — primary surface for the
  // typed `logTyped` API in api-cloudrun.
  type TypedLogRecord,
  MSG_SCHEMA_REGISTRY,
  // `typesense_sync_state`'s outcome. Exported so the emitter can ANNOTATE its
  // variable rather than pass a bare string into a passthrough record — that is
  // what makes a typo a compile error at the assignment instead of a row the
  // alert silently never matches.
  type TypesenseSyncOutcome,
} from "./log/mod.ts";

export {
  StoreSchema,
  CreateStoreInput,
  UpdateStoreInput,
  type Store,
  type CreateStoreInputType,
  type UpdateStoreInputType,
} from "./store.ts";

export {
  TagSchema,
  CreateTagInput,
  UpdateTagInput,
  DeleteTagInput,
  type Tag,
  type CreateTagInputType,
  type UpdateTagInputType,
  type DeleteTagInputType,
} from "./tag.ts";

export {
  RoleSchema,
  type Role,
  RoleSummarySchema,
  type RoleSummary,
  roleIssues,
  CreateRoleInput,
  type CreateRoleInputType,
  UpdateRoleInput,
  type UpdateRoleInputType,
} from "./role.ts";

export {
  ThreadSchema,
  UpdateThreadInput,
  type Thread,
  type UpdateThreadInputType,
} from "./thread.ts";

export {
  CommentSchema,
  CommentBody,
  CreateCommentInput,
  UpdateCommentInput,
  CommentReactionInput,
  type Comment,
  type CommentBodyJson,
  type CreateCommentInputType,
  type UpdateCommentInputType,
  type CommentReactionInputType,
  type ReactionActionType,
} from "./comment.ts";

export {
  ListSchema,
  ListLockKeyEnum,
  CreateListInput,
  UpdateListInput,
  type List,
  type ListLockKey,
  type CreateListInputType,
  type UpdateListInputType,
} from "./list.ts";

export {
  CardActionSchema,
  CardSchema,
  CardDates,
  CardCustodyActionEnum,
  CARD_ACTION_LADDER,
  CardLockKeyEnum,
  CardOrganization,
  CardFulfillmentsSource,
  CardSources,
  CardStatusEnum,
  CARD_STATUSES,
  CreateCardInput,
  isEventCard,
  isPurchaseCard,
  CardPurchasesSource,
  UpdateCardInput,
  type CardPurchasesSourceType,
  type Card,
  type CardAction,
  type CardDatesType,
  type CardLockKey,
  type CardOrganizationType,
  type CardFulfillmentsSourceType,
  type CardStatus,
  type CreateCardInputType,
  type UpdateCardInputType,
} from "./card.ts";

export {
  RecurrenceSchema,
  RecurrencePrototype,
  RecurrenceRule,
  RecurrenceFreqEnum,
  RecurrenceStatusEnum,
  RecurrenceWeekdayEnum,
  CreateRecurrenceInput,
  UpdateRecurrenceInput,
  type Recurrence,
  type RecurrencePrototypeType,
  type RecurrenceRuleType,
  type RecurrenceFreq,
  type RecurrenceStatus,
  type RecurrenceWeekday,
  type CreateRecurrenceInputType,
  type UpdateRecurrenceInputType,
} from "./recurrence.ts";

export {
  formatRolePermission,
  isMachinePermission,
  isOrganizationPermission,
  isPermission,
  MACHINE_PERMISSIONS,
  type MachinePermission,
  ORGANIZATION_PERMISSIONS,
  ORGANIZATION_SCOPE,
  organizationScopedPermission,
  type OrganizationPermission,
  type OrganizationScopedPermission,
  type ParsedRolePermission,
  parseRolePermission,
  PERMISSION_SCOPE_SEPARATOR,
  PERMISSIONS,
  type Permission,
  type RolePermission,
  type RouteMethod,
  type RouteManifest,
  type RouteManifestEntry,
} from "./permissions.ts";

export {
  HolidayDatesSchema,
  type HolidayDates,
} from "./holiday-dates.ts";

export {
  HolidayDefinitionSchema,
  CreateHolidayDefinitionInput,
  UpdateHolidayDefinitionInput,
  type HolidayDefinition,
  type HolidayType,
  type HolidayWeekInputType,
  type CreateHolidayDefinitionInputType,
  type CreateFixedHolidayInputType,
  type CreateVariableHolidayInputType,
  type UpdateHolidayDefinitionInputType,
  type UpdateFixedHolidayInputType,
  type UpdateVariableHolidayInputType,
} from "./holiday-definition.ts";

export {
  HolidaySnapshotSchema,
  type HolidaySnapshot,
  type HolidaySnapshotYearRange,
} from "./holiday-snapshot.ts";

export {
  BillingSettingsSchema,
  type BillingSettings,
  type OosChargeProducts,
  type UpdateBillingSettingsInput,
  UpdateBillingSettingsInputSchema,
} from "./billing-settings.ts";
export {
  type PriceFormulaDefaults,
  PriceFormulaDefaultsSchema,
  type PricingSettings,
  PricingSettingsSchema,
  type UpdatePricingSettingsInput,
  UpdatePricingSettingsInputSchema,
} from "./pricing-settings.ts";
export { type TaxCatalogStamp, TaxCatalogStampSchema } from "./tax-catalog-stamp.ts";
export { type SettingsDocument, SettingsSchema } from "./settings.ts";

export {
  CacheGeocodesSchema,
  type CacheGeocodes,
  type CacheGeocodesAddress,
} from "./cache-geocodes.ts";

export {
  DESTINATION_LEVELS,
  DestinationSchema,
  DestinationContactRef,
  DestinationPathNode,
  type Destination as DestinationDoc,
  type DestinationContactRefType,
  type DestinationLevelType,
  type DestinationPathNodeType,
} from "./destination.ts";

export { foldName } from "./_name-key.ts";

export {
  DepartmentTypeSchema,
  CreateDepartmentTypeInput,
  UpdateDepartmentTypeInput,
  type DepartmentType,
  type CreateDepartmentTypeInputType,
  type UpdateDepartmentTypeInputType,
} from "./department-type.ts";

export {
  CreateNameSynonymInput,
  type CreateNameSynonymInputType,
  NAME_SYNONYM_LIMITS,
  type NameSynonym,
  nameSynonymKey,
  NameSynonymSchema,
  normalizeSynonymNames,
  UpdateNameSynonymInput,
  type UpdateNameSynonymInputType,
} from "./name-synonym.ts";

export {
  SupplierSchema,
  CreateSupplierInput,
  UpdateSupplierInput,
  type Supplier,
  type CreateSupplierInputType,
  type UpdateSupplierInputType,
} from "./supplier.ts";

export {
  PURCHASE_STATUSES,
  PurchaseStatusEnum,
  PURCHASE_ITEM_TYPES,
  PurchaseItemTypeEnum,
  PURCHASE_PRODUCT_ITEM_TYPES,
  PurchaseItemDatesSchema,
  PurchaseLinePriceSchema,
  purchaseLineMoneyIssues,
  purchaseItemBasis,
  PurchaseLandedCostSchema,
  PurchaseSaleItemSchema,
  PurchaseRentalItemSchema,
  PurchaseServiceItemSchema,
  PurchaseReplacementItemSchema,
  payablePostingIssues,
  PurchaseItemSchema,
  PurchaseRowSchema,
  PurchaseDestinationSchema,
  isKitHeaderLine,
  isPurchaseLine,
  isFlatMeterCounts,
  purchaseLines,
  purchaseLinePair,
  purchaseHireWindow,
  type PurchaseRow,
  type PurchaseDestination,
  type PayableDividerType,
  PurchaseSchema,
  deriveQueryByItemTypes,
  type PurchaseLineRef,
  PurchaseLineRefSchema,
  deriveQueryByOrders,
  deriveQueryByProducts,
  purchaseItemProduct,
  payableLineUid,
  payableLineUidIssue,
  payableInputUidIssue,
  type PayableLineUidFields,
  PurchaseLandedCostInput,
  PurchaseItemInput,
  PurchaseRowInput,
  PurchaseDestinationInput,
  CreatePurchaseInput,
  UpdatePurchaseInput,
  ExtendSubrentInput,
  type PurchaseStatusType,
  type PurchaseItemTypeType,
  type PurchaseProductItemTypeType,
  type PurchaseItemDates,
  type PurchaseLinePrice,
  type PurchaseLinePriceInputType,
  type PurchaseLandedCost,
  type PurchaseSaleItem,
  type PurchaseRentalItem,
  type PurchaseServiceItem,
  type PurchaseReplacementItem,
  type PurchaseItem,
  type PurchasePostedItem,
  type Purchase,
  type PurchaseLandedCostInputType,
  type PurchaseSaleItemInputType,
  type PurchaseRentalItemInputType,
  type PurchaseServiceItemInputType,
  type PurchaseReplacementItemInputType,
  type PurchaseItemInputType,
  type PurchaseRowInputType,
  type PurchaseDestinationRowInputType,
  type PurchaseGroupRowInputType,
  type PurchaseDestinationInputType,
  type CreatePurchaseInputType,
  type UpdatePurchaseInputType,
  type ExtendSubrentInputType,
  type ExtendSubrentLineType,
} from "./purchase.ts";

export {
  PURCHASE_DOCUMENT_ORIGINS,
  PurchaseDocumentOriginEnum,
  PURCHASE_BILL_XERO_DOCUMENTS,
  PurchaseBillXeroDocumentEnum,
  PurchaseDocumentProductItemSchema,
  PurchaseDocumentReplacementItemSchema,
  PurchaseDocumentServiceItemSchema,
  PurchaseDocumentLinePriceSchema,
  UpdatePurchaseBillInput,
  PurchaseDocumentItemSchema,
  PurchaseBillTotalsSchema,
  PurchaseBillSchema,
  PurchaseDocPurchaseItem,
  PurchaseDocumentRowSchema,
  PurchaseDocDestinationSchema,
  purchaseDocumentLines,
  purchaseLineKeyOf,
  deriveQueryByPurchases,
  type PurchaseDocPurchaseItemType,
  type PurchaseDocumentRow,
  type PurchaseDocDestination,
  PURCHASE_CREDIT_REASONS,
  PurchaseCreditReasonEnum,
  PURCHASE_CREDIT_STATUSES,
  PurchaseCreditStatusEnum,
  deriveCreditStatus,
  PurchaseCreditSchema,
  PurchaseCreditItemInput,
  creditItemMemoCents,
  PurchaseDocumentItemInput,
  CreatePurchaseBillInput,
  CreatePurchaseCreditInput,
  type PurchaseDocumentOriginType,
  type PurchaseBillXeroDocumentType,
  type PurchaseDocumentProductItem,
  type PurchaseDocumentReplacementItem,
  type PurchaseDocumentServiceItem,
  type PurchaseDocumentLinePrice,
  type PurchaseBillDividerInputType,
  type PurchaseBillLineInputType,
  type PurchaseBillLinePriceInputType,
  type PurchaseBillProductLineInputType,
  type PurchaseBillReplacementLineInputType,
  type PurchaseBillServiceLineInputType,
  PurchaseBillRowInput,
  type PurchaseBillRowInputType,
  type UpdatePurchaseBillInputType,
  PurchaseBillDestinationInput,
  type PurchaseBillDestinationInputType,
  type PurchaseDocumentItem,
  type PurchaseDocumentPostedItem,
  type PurchaseBillTotals,
  type PurchaseBill,
  type PurchaseCreditStatusType,
  derivePurchaseCreditSources,
  type PurchaseCredit,
  purchaseCreditPurchaseUid,
  type PurchaseDocumentItemInputType,
  type PurchaseCreditItemInputType,
  type PurchaseDocumentChargeItemInputType,
  type CreatePurchaseBillInputType,
  type CreatePurchaseCreditInputType,
} from "./purchase-bill.ts";

export {
  isPurchaseReceiptLineItem,
  type PurchaseReceipt,
  type PurchaseReceiptDestinationItemType,
  type PurchaseReceiptGroupItemType,
  PurchaseReceiptItem,
  type PurchaseReceiptItemType,
  PurchaseReceiptLineItem,
  type PurchaseReceiptLineItemType,
  PurchaseReceiptSchema,
  CrossReceiptBookingUpdateInput,
  type CrossReceiptBookingUpdateInputType,
  type PurchaseReceiptItemInputLineType,
  UpdatePurchaseReceiptDestinationsInput,
  type UpdatePurchaseReceiptDestinationsInputType,
  UpdatePurchaseReceiptItemsInput,
  type UpdatePurchaseReceiptItemsInputType,
} from "./purchase-receipt.ts";

export {
  LocationTypeSchema,
  CreateLocationTypeInput,
  UpdateLocationTypeInput,
  type LocationType,
  type LocationTypeProductCapacity,
  type LocationTypeDimensions,
  type CreateLocationTypeInputType,
  type UpdateLocationTypeInputType,
} from "./location-type.ts";

export {
  LocationSchema,
  CreateLocationInput,
  UpdateLocationInput,
  SetLocationProductDefaultInput,
  type SetLocationProductDefaultInputType,
  type Location,
  type LocationProductCapacity,
  type LocationProduct,
  type CreateLocationInputType,
  type UpdateLocationInputType,
} from "./location.ts";

export {
  ChartOfAccountsSchema,
  COAClass,
  COACode,
  COAStatus,
  COAType,
  UpdateChartOfAccountsInput,
  type ChartOfAccounts,
  type COAClassType,
  type COACodeType,
  type COAStatusType,
  type COATypeType,
  type UpdateChartOfAccountsInputType,
} from "./chart-of-accounts.ts";

export {
  TrackingCategorySchema,
  CreateTrackingCategoryInput,
  UpdateTrackingCategoryInput,
  type TrackingCategory,
  type CreateTrackingCategoryInputType,
  type UpdateTrackingCategoryInputType,
} from "./tracking-category.ts";

export {
  ProductSchema,
  CreateProductInput,
  UpdateProductInput,
  type Product,
  type CreateProductInputType,
  type UpdateProductInputType,
  type ProductAlternate,
  AuthoredComponentSchema,
  type AuthoredProductComponent,
  ComponentSchema,
  type ProductComponent,
  COMPONENT_QUANTITY_DECIMALS,
  roundComponentQuantity,
  // The `price_overridden` vocabulary. ⚠️ Shipped in `10.0.0-beta.342` reachable
  // only from `./product.ts` — the field existed and the enum to populate it did
  // not, because this barrel lists exports EXPLICITLY and nothing checks that a
  // new one was added. A consumer importing from `@cfs/core/schemas` got
  // "does not provide an export named ComponentPriceKeyEnum".
  COMPONENT_PRICE_KEYS,
  ComponentPriceKeyEnum,
  type ComponentPriceKeyType,
  type ProductPrice,
  checkCatalogPrice,
  type ProductShipping,
  type ProductWebshop,
  // The cost model (serialized-subrent § 7a).
  COGS_TRIGGERS,
  CogsTriggerEnum,
  type CogsTriggerType,
  COGS_OWNERSHIPS,
  CogsOwnershipEnum,
  type CogsOwnershipType,
  CogsEntry,
  CogsEntryInput,
  type CogsEntryType,
  type CogsSaleEntryType,
  type CogsActivationEntryType,
} from "./product.ts";

export {
  WebshopProductSchema,
  type WebshopProduct,
  type WebshopProductComponent,
  type WebshopProductImage,
  type WebshopPrice,
  type WebshopProductShipping,
} from "./webshop-product.ts";

export {
  BookingSchema,
  isCustomLineBooking,
  BOOKING_STATUSES,
  BookingStatusEnum,
  type BookingStatusType,
  OPEN_BOOKING_STATUSES,
  BookingBreakdownSchema,
  BOOKING_BREAKDOWN_TERMINAL_KEYS,
  BOOKING_UNIT_BUCKETS,
  type BookingUnitBucketType,
  type BookingUnitSetsType,
  BookingUnitSetsSchema,
  emptyBookingBreakdown,
  emptyBookingUnitSets,
  CUSTODY_HISTORY_KEYS,
  OUTBOUND_RECEIVED_KEYS,
  OUTBOUND_RETURNED_KEYS,
  OUT_OF_SERVICE_KEYS,
  RECORD_STAGES,
  type OutOfServiceKeyType,
  type Booking,
  type BookingBreakdown,
  type BookingDestinationRef,
  BookingDestinationRefSchema,
  type BookingStore,
  BookingStoreSchema,
  type BookingStoreLocation,
  UpdateBookingInput,
  type UpdateBookingInputType,
  BookingUpdate,
  type BookingUpdateType,
  BulkBookingUpdateInput,
  type BulkBookingUpdateInputType,
  CrossOrderBookingUpdateInput,
  type CrossOrderBookingUpdateInputType,
  BulkBookingUpdateResponse,
  type BulkBookingUpdateResponseType,
  UpdateBookingResponse,
  type UpdateBookingResponseType,
  StagedFromOtherRow,
  type StagedFromOtherRowType,
  PreppedElsewhere,
  type PreppedElsewhereType,
  UnprocessedReceipt,
  type UnprocessedReceiptType,
  ShelfShortfall,
  type ShelfShortfallType,
  HistoryShortfall,
  type HistoryShortfallType,
  BOOKING_SOURCE_COLLECTIONS,
  BOOKING_TYPES,
  type BookingLadderField,
  type BookingLadderFields,
  type BookingOrganization,
  type BookingSource,
  type BookingSourceCollection,
  BookingSourceSchema,
  INBOUND_RECEIVED_KEYS,
  INBOUND_RETURNED_KEYS,
  type BookingTypeType,
  BookingTypeEnum,
  InboundBreakdownSchema,
} from "./booking.ts";

export {
  InboundBookingAction,
  type InboundBookingActionType,
  InboundBookingActions,
  InboundBookingUpdate,
  type InboundBookingUpdateType,
  BulkInboundBookingUpdateInput,
  type BulkInboundBookingUpdateInputType,
  inboundRecordSlot,
} from "./booking-inbound.ts";
export type { CustodyPairDatesInputType, CustodyPairInputType, CustodyRowInputType } from "./_custody-input.ts";
export type { CrossDocumentLeverInputType } from "./_lever-input.ts";
export {
  BookingAction,
  type BookingActionType,
  BookingActions,
  BookingActionsInput,
  type BookingActionsInputType,
  custodyMovementSlot,
  duplicateCustodySlots,
  FLAG_SLOT_REASONS,
  InboundTransitionIdEnum,
  isCustomerCustodyStep,
  isLossUndo,
  markReasonOf,
  OutboundTransitionIdEnum,
  OWNED_KEYS_BY_TYPE,
  ownsKey,
  TAKE_BACK_ORDER,
} from "./custody.ts";
export {
  DOCUMENT_ACTION_IDS,
  DOCUMENT_ACTIONS,
  type DocumentActionDefinition,
  type DocumentActionId,
  type DocumentActionRole,
} from "./document-action.ts";

export {
  type FreezeEnforcement,
  type FreezeNotApplicable,
  INITIATOR_FIELD_CLASSES,
  INITIATOR_FIELD_FREEZE,
  type InitiatorFieldClass,
  type InitiatorFieldFreezeContract,
} from "./initiator-freeze.ts";
export {
  CUSTODY_FIELD_CLASSES,
  CUSTODY_FIELD_FREEZE,
  type CustodyFieldClass,
  type CustodyFieldFreezeContract,
} from "./custody-freeze.ts";
export {
  OOS_FIELD_CLASSES,
  OOS_FIELD_FREEZE,
  type OOSFieldClass,
  type OOSFieldFreezeContract,
} from "./out-of-service-freeze.ts";

export {
  ACCEPTS_PAYMENT_STATUSES,
  billingInCreditPool,
  canOperatorTransition,
  checkInvoiceExchangedFor,
  CreateInvoiceInput,
  billingIsLive,
  billingIsOwed,
  billingOnAccount,
  INVOICE_STATUS_CONTRACTS,
  type InvoiceStatusContract,
  INVOICE_FIELD_CLASSES,
  INVOICE_FIELD_FREEZE,
  type InvoiceFieldClass,
  type BillingFrozenWhen,
  type InvoiceFieldFreezeContract,
  InvoiceDocDestination,
  InvoiceDestinationInput,
  InvoiceDocDestinationItem,
  InvoiceDocItem,
  InvoiceDocLineItem,
  InvoiceDocOrderItem,
  LIVE_IN_XERO_STATUSES,
  REACHED_XERO_STATUSES,
  SETTLED_STATUSES,
  InvoiceItemInputLine,
  InvoiceItemInputDestination,
  InvoiceItemInputGroup,
  InvoiceItemInputOrder,
  InvoiceSchema,
  isInvoiceLineItem,
  UpdateInvoiceInput,
  VoidBillingInput,
  type CreateInvoiceInputType,
  type Invoice,
  type InvoiceDocDestinationType,
  type InvoiceDestinationInputType,
  type InvoiceDocDestinationItemType,
  type InvoiceDocItemPriceType,
  type InvoiceDocItemType,
  type InvoiceDocLineItemType,
  type InvoiceDocOrderItemType,
  type InvoiceDocTotalsType,
  type InvoiceItemInputType,
  type InvoiceItemInputLineType,
  type InvoiceItemInputDestinationType,
  type InvoiceItemInputGroupType,
  type InvoiceItemInputOrderType,
  type InvoiceStatusType,
  type UpdateInvoiceInputType,
  type VoidBillingInputType,
} from "./invoice.ts";


export {
  TaxCodeSchema,
  CreateTaxCodeInput,
  UpdateTaxCodeInput,
  type TaxCode,
  type CreateTaxCodeInputType,
  type UpdateTaxCodeInputType,
} from "./taxes-code.ts";

export {
  TaxRateSchema,
  TaxRateBody,
  CreateTaxRateInput,
  UpdateTaxRateInput,
  type TaxRate,
  type TaxRateBodyType,
  type CreateTaxRateInputType,
  type UpdateTaxRateInputType,
  XeroTaxComponent,
  type XeroTaxComponentType,
} from "./taxes-rate.ts";

export {
  TaxClassSchema,
  CreateTaxClassInput,
  UpdateTaxClassInput,
  type TaxClass,
  type CreateTaxClassInputType,
  type UpdateTaxClassInputType,
} from "./taxes-class.ts";

export {
  PriceFormulaSchema,
  CreatePriceFormulaInput,
  UpdatePriceFormulaInput,
  PriceFormulaMeterSourceEnum,
  PriceFormulaMeterCountEnum,
  PriceFormulaSegmentUnitEnum,
  PriceFormulaSegmentConsumeEnum,
  PriceFormulaSegmentRoundingEnum,
  PriceFormulaMinimumUnitEnum,
  PriceFormulaMinimumScopeEnum,
  PriceFormulaGapAllowanceSchema,
  PriceFormulaMeterSchema,
  PriceFormulaAnchorSchema,
  PriceFormulaSegmentSchema,
  PriceFormulaMinimumSchema,
  RateKey,
  priceFormulaRuleIssues,
  PRICE_FORMULA_BASES,
  PriceFormulaBasisEnum,
  priceFormulaBasis,
  PriceFormulaRefSchema,
  PriceFormulaRefInput,
  RateSnapshotSchema,
  TierCountSchema,
  type TierCountType,
  DatedRateSchema,
  DatedRateInput,
  datedRatesIssues,
  checkDatedRates,
  type PriceFormulaBasis,
  type PriceFormulaRef,
  type RateSnapshotType,
  type DatedRate,
  type PriceFormula,
  type PriceFormulaRule,
  type PriceFormulaMeter,
  type PriceFormulaMeterSource,
  type PriceFormulaMeterCount,
  type PriceFormulaGapAllowance,
  type PriceFormulaAnchor,
  type PriceFormulaSegment,
  type PriceFormulaSegmentUnit,
  type PriceFormulaSegmentConsume,
  type PriceFormulaSegmentRounding,
  type PriceFormulaMinimum,
  type PriceFormulaMinimumUnit,
  type PriceFormulaMinimumScope,
  type CreatePriceFormulaInputType,
  type UpdatePriceFormulaInputType,
} from "./price-formula.ts";

export {
  InventoryLedgerSchema,
  type InventoryLedger,
} from "./inventory-ledger.ts";

export {
  MovementSchema,
  MOVEMENT_TYPES,
  MovementTypeEnum,
  MOVEMENT_CONTRACTS,
  MOVEMENT_UNDOES,
  UNDO_MOVEMENT_TYPES,
  type UndoMovementTypeType,
  type ForwardMovementTypeType,
  type BaseMovementContract,
  PLACE_KINDS,
  MovementLine,
  MovementUnit,
  MovementCustody,
  MovementService,
  MovementCost,
  MovementAllocationInput,
  allocationUnitsIssue,
  duplicateAllocation,
  MovementUnitInput,
  type MovementUnitInputType,
  UNIT_SERIAL_IN_TYPES,
  getTransactionMultiplier,
  isReturnPostingType,
  RETURN_POSTING_DIRECTIONS,
  hasCosts,
  getDisplayTransactionTypes,
  CreateTransactionInput,
  UpdateTransactionInput,
  ReverseTransactionInput,
  CreateStoreTransferInput,
  StoreTransferLineInput,
  type Movement,
  type MovementTypeType,
  type MovementContract,
  type MovementLineType,
  type MovementUnitType,
  type MovementCustodyType,
  type MovementServiceType,
  type MovementCostType,
  type MovementAllocationInputType,
  type PlaceKindType,
  type CreateTransactionInputType,
  type UpdateTransactionInputType,
  type ReverseTransactionInputType,
  type CreateStoreTransferInputType,
  type StoreTransferLineInputType,
  type StoreTransferLineBase,
  type PlainTransferLineInputType,
  type RestageLineInputType,
  BOOKING_LADDERS,
  type BookingLadderType,
  placeKindsForCustodyKey,
} from "./transaction.ts";

export {
  OutOfServiceSchema,
  type RecordBookingSources,
  recordBookingSources,
  type OutOfService,
  FOUND_DURING_COLLECTIONS,
  FoundDuring,
  FoundDuringInput,
  foundDuringKey,
  type FoundDuringType,
  ProductRef,
  recordHire,
  type ProductRefType,
  OOS_STATUSES,
  OOS_USER_STATUSES,
  OOSStatusEnum,
  type OOSStatusType,
  OOS_BREAKDOWN_KEYS,
  OOS_BREAKDOWN_TERMINAL_KEYS,
  OOS_BREAKDOWN_LABELS,
  type OOSBreakdownKeyType,
  type OOSBreakdownTerminalKeyType,
  OOSBreakdownSchema,
  OOSBreakdownInput,
  type OOSBreakdownInputType,
  type OOSBreakdown,
  oosBucketQuantity,
  oosBucketUnits,
  sumOOSBuckets,
  fullOOSBreakdown,
  OOSUnitsSchema,
  OOSUnitsInput,
  type OOSUnitsInputType,
  type OOSUnitsType,
  type OOSStore,
  type OOSStoreLocation,
  type OOSDates,
  CreateOutOfServiceInput,
  type CreateOutOfServiceInputType,
  OOSDestinationInput,
  type OOSDestinationInputType,
  UpdateOutOfServiceInput,
  type UpdateOutOfServiceInputType,
} from "./out-of-service.ts";
export {
  type BillingSettlement,
  CreateSettlementInput,
  type CreateSettlementInputType,
  isBillingSettlement,
  ReverseSettlementInput,
  type ReverseSettlementInputType,
  type SettlementAllocationInputType,
  SettlementBillingRefInput,
  type SettlementCreditRefInputType,
  SettlementCreditRefInput,
  isSideSettlement,
  type Settlement,
  type SettlementBillingRef,
  SettlementBillingRefSchema,
  type SettlementCreditRef,
  SettlementCreditRefSchema,
  settlementReasonLegal,
  SettlementSchema,
  settlementSide,
  type SideSettlement,
} from "./settlement.ts";
export {
  CREDIT_NOTE_REASONS,
  COA_BAD_DEBT,
  deriveCreditPostingAccount,
  deriveCreditNoteSources,
  type CreditNoteBillingSource,
  type CreditNote,
  type CreditNoteDocItemPrice,
  CreditNoteDocLineItem,
  type CreditNoteDocLineItem as CreditNoteDocLineItemType,
  CreditNoteSchema,
  CreditNoteStatusEnum,
  type CreditNoteStatusType,
  CREDIT_NOTE_STATUS_CONTRACTS,
  CreateCreditNoteInput,
  type CreateCreditNoteInputType,
  VoidCreditInput,
  type VoidCreditInputType,
  VoidResponse,
  type VoidResponseType,
  type CreateCreditNoteItemInputType,
  creditIsLive,
  type CreditNoteStatusContract,
  type CreditNoteDocTotals,
  CreditNoteDocTotalsSchema,
  CreditNoteDocItem,
  type CreditNoteDocItemType,
  CreditDocBillingItem,
  type CreditDocBillingItemType,
  type CreditSourceRow,
  isCreditNoteLine,
  creditNoteLines,
  creditLineBillingPointer,
  creditLineShapeIssues,
} from "./credit-note.ts";

export {
  STOCK_UNAVAILABLE_KINDS,
  type Stock,
  StockLockSchema,
  type StockLock,
  StockSchema,
  StockUnavailableKindEnum,
  type StockUnavailableEntry,
  type StockUnavailableKindType,
  STOCK_SUPPLY_KINDS,
  StockSupplyKindEnum,
  type StockSupplyEntry,
  type StockSupplyKindType,
} from "./stock.ts";

export {
  TypesenseConfigSchema,
  type TypesenseConfig,
  type TypesenseConfigReindexStats,
} from "./typesense-config.ts";

export {
  FILE_KINDS,
  FILE_KIND_CONTRACTS,
  FileKey,
  FileRecordKey,
  GoldenDiffFileKey,
  ImageCutoutFileKey,
  ImageMasterFileKey,
  ImageOriginalFileKey,
  InvoiceFileKey,
  PackingListFileKey,
  PublicImageFileKey,
  QuoteFileKey,
  Sha256Hex,
  StatementFileKey,
  UploadFileKey,
  goldenDiffFileKey,
  imageCutoutFileKey,
  imageMasterFileKey,
  imageOriginalFileKey,
  invoiceFileKey,
  packingListFileKey,
  parseFileKey,
  publicImageFileKey,
  quoteFileKey,
  statementFileKey,
  uploadFileKey,
  type FileKind,
  type FileKindContract,
  type FileType,
  type ParsedFileKey,
} from "./file-key.ts";

export {
  FileCustomerScopeSchema,
  FileImageSchema,
  fileKindOf,
  fileNodeKey,
  FilePathNode,
  FileRecipeSchema,
  FileSchema,
  IMAGE_DIGITAL_SOURCE_TYPES,
  IMAGE_FAILURE_CODES,
  IMAGE_DISPLAY_SOURCES,
  IMAGE_SOURCES,
  IMAGE_VIEWS,
  ImageDigitalSourceTypeEnum,
  ImageDisplaySourceEnum,
  ImageFailureCodeEnum,
  ImageSourceEnum,
  ImageViewEnum,
  isFileOutputKind,
  isUploadedKind,
  numberedFileUid,
  parseNumberedFileUid,
  statementScopeNodes,
  StoredFileSchema,
  type CropRecipe,
  type DocumentRecipeCore,
  type FileCustomerScope,
  type FileDoc,
  type FileFailure,
  type FileImage,
  type FileKindInput,
  type FilePathNodeType,
  type FileRecipe,
  type FileRecipeKind,
  type FileRootNode,
  type FileSelfNode,
  type ImageDigitalSourceType,
  type ImageDisplaySource,
  type ImageFailureCode,
  type ImageFocalPoint,
  type ImageRecipeCore,
  type ImageRequest,
  type ImageSource,
  type ImageView,
  type InvoiceRecipe,
  type NumberedFile,
  type PackingListRecipe,
  type QuoteRecipe,
  type RemoveBackgroundRecipe,
  type StatementRecipe,
  type StoredFile,
} from "./file.ts";

export {
  FILE_RETENTION,
  FILE_ROOT_COLLECTIONS,
  FILE_ROOTS,
  type FileAccessContract,
  type FileOriginalKind,
  type FileOutputKind,
  type FileRecordKind,
  type FileRetention,
  type FileRootCollection,
  type FileRootContract,
} from "./_file-roots.ts";

export {
  FILE_SHARE_CONTEXTS,
  FileSettingsSchema,
  FileShareDefaultsSchema,
  INITIAL_FILE_SHARE_DEFAULTS,
  UpdateFileSettingsInputSchema,
  type FileSettings,
  type FileShareContext,
  type FileShareDefaults,
  type UpdateFileSettingsInput,
} from "./file-settings.ts";

export {
  ROW_ACCESS,
  type OwnReaders,
  type RowAccessContract,
  type RowAccessKey,
} from "./_row-access.ts";

export {
  WebhookEventSchema,
  type WebhookEvent,
} from "./webhook-event.ts";

export {
  CounterSchema,
  type Counter,
} from "./counter.ts";

export {
  PreviewRecordSchema,
  type PreviewRecord,
} from "./template-preview.ts";

export {
  McpOAuthClientSchema,
  McpOAuthAuthorizeRequestSchema,
  McpOAuthCodeSchema,
  McpOAuthTokenSchema,
  type McpOAuthClient,
  type McpOAuthAuthorizeRequest,
  type McpOAuthCode,
  type McpOAuthPermissionEnd,
  type McpOAuthToken,
} from "./mcp-oauth.ts";

export {
  MovementSessionItemSchema,
  MovementSessionOrderRefSchema,
  MovementSessionSchema,
  type MovementSession,
  type MovementSessionItem,
  type MovementSessionOrderRef,
} from "./movement-session.ts";

export {
  CreateUnitsInput,
  type CreateUnitsInputType,
  foldSerial,
  MAX_UNITS_PER_CREATE,
  MAX_UNITS_PER_ROSTER,
  SERIAL_CHANGE_REASONS,
  SerialChangeReasonEnum,
  type SerialChangeReasonType,
  SerialNumber,
  UNIT_STATUSES,
  UNIT_USER_SERIAL_REASONS,
  UNIT_USER_STATUSES,
  UnitNumber,
  UnitSchema,
  UnitSerialHistoryEntry,
  type UnitSerialHistoryEntryType,
  type UnitSerialChangeInputType,
  UnitSet,
  UnitStatusEnum,
  type UnitStatusType,
  type UnitType,
  UnitUserSerialReasonEnum,
  type UnitUserSerialReasonType,
  UnitUserStatusEnum,
  type UnitUserStatusType,
  UpdateUnitInput,
  type UpdateUnitInputType,
} from "./unit.ts";
export {
  UNIT_ROSTER_STATES,
  type UnitRoster,
  UnitRosterEntry,
  type UnitRosterEntryType,
  UnitRosterKey,
  UnitRosterSchema,
  type UnitRosterStateType,
} from "./unit-roster.ts";

export {
  PICK_SHEET_GATES,
  PICK_SHEET_LEGS,
  PickSheetBookingSchema,
  PickSheetDestinationSchema,
  PickSheetGateEnum,
  pickSheetGateAdmits,
  PickSheetItemSchema,
  pickSheetItemOwnsBooking,
  PickSheetLegEnum,
  legDirectionFromBreakdown,
  pickSheetLegAdmits,
  pickSheetLegDirection,
  PickSheetOrderSchema,
  PickSheetSchema,
  PickSheetScopeSchema,
  type PickSheet,
  type PickSheetBooking,
  type PickSheetDestination,
  type PickSheetGatePair,
  type PickSheetGateType,
  type PickSheetItem,
  type PickSheetLegCustody,
  type PickSheetLegType,
  type PickSheetOrder,
  type PickSheetScope,
} from "./pick-sheet.ts";

// ⚠️ **Barrel-only, and there is deliberately no `core/deno.json` subpath** —
// the `pick-sheet.ts` model. 🔴 **No gate catches a missing barrel export**
// (`beta.342` shipped exactly that), and the `console.log("ok")` smoke check
// fails OPEN, so this block is verified by hand against the module's exports.
export {
  AGING_ANCHORS,
  AGING_BUCKET_EDGES,
  AGING_BUCKETS,
  AgingAnchorEnum,
  agingBucketOf,
  AgingBucketEnum,
  AgingReportSchema,
  AgingRowSchema,
  AgingScopeSchema,
  AgingTotalsSchema,
  type AgingAnchorType,
  type AgingBucketEdge,
  type AgingBucketType,
  type AgingReport,
  type AgingRow,
  type AgingScope,
  type AgingTotals,
  OrgStatementSchema,
  STATEMENT_FORMATS,
  type StatementRequestSnapshot,
  StatementRequestSnapshotSchema,
  StatementFormatEnum,
  StatementLineSchema,
  SubrentMarginCostLineSchema,
  SubrentMarginReportSchema,
  SubrentMarginRowSchema,
  SubrentMarginTotalsSchema,
  SubrentMarginUnattributedSchema,
  type SubrentMarginCostLine,
  type SubrentMarginReport,
  type SubrentMarginRow,
  type SubrentMarginTotals,
  type SubrentMarginUnattributed,
  type InvoiceAging,
  type OrgStatement,
  type StatementFormatType,
  type StatementLine,
} from "./reporting.ts";

// Operational alerts (`GET /alerts`). Barrel-only, like `schemas/reporting.ts` above —
// no gate catches a missing barrel export, so this block is checked by hand
// against the module's exports.
export {
  ALERT_AUDIENCE_LABEL,
  ALERT_AUDIENCE_PERMISSION,
  ALERT_AUDIENCES,
  ALERT_SEVERITIES,
  ALERT_STATES,
  ALERT_SUBJECT_COLLECTIONS,
  AlertAudienceEnum,
  alertAudienceOf,
  AlertSchema,
  AlertSeverityEnum,
  alertSeverityOf,
  AlertsResponseSchema,
  AlertStateEnum,
  AlertSubjectSchema,
  DismissAlertInput,
  type Alert,
  type AlertAudienceType,
  type AlertSeverityType,
  type AlertsResponse,
  type AlertStateType,
  type AlertSubject,
  type AlertSubjectCollectionType,
  type DismissAlertInputType,
} from "./alert.ts";

export {
  TEMPLATE_SOURCE_COLLECTIONS,
  TEMPLATE_TARGET_COLLECTIONS,
  TEMPLATE_SURFACES,
  TemplateSchema,
  TemplateInputSchema,
  FixtureMetaSchema,
  type Template,
  type TemplateInputType,
  type TemplateContext,
  type TemplateDependsOn,
  type FixtureMeta,
  type TemplateSourceCollectionType,
  type TemplateTargetCollectionType,
  type TemplateSurfaceType,
} from "./template.ts";

export {
  TEMPLATE_VERSION_STATUSES,
  TEMPLATE_PARAM_TYPES,
  TEMPLATE_COMMIT_TYPES,
  GOLDEN_DIFF_VERDICTS,
  TemplateVersionSchema,
  TemplateParamSchema,
  RenderParamsContextSchema,
  CommitMetaSchema,
  BlobRefSchema,
  GoldenDiffSchema,
  GoldenLastAttemptSchema,
  UpdateTemplateVersionInput,
  type TemplateVersion,
  type TemplateVersionStatusType,
  type TemplateParam,
  type TemplateParamType,
  type TemplateCommitType,
  type RenderParamsContext,
  type CommitMeta,
  type BlobRef,
  type GoldenDiff,
  type GoldenDiffVerdict,
  type GoldenLastAttempt,
  type UpdateTemplateVersionInputType,
} from "./template-version.ts";

export {
  TemplateComponentSchema,
  TemplateComponentInputSchema,
  type TemplateComponent,
  type TemplateComponentInputType,
} from "./template-component.ts";

// ── Propagation ─────────────────────────────────────────────────────

export type {
  AggregateDefinition,
  CollectionRule,
  FieldMapping,
  FieldPath,
  PropagationMode,
  PropagationModule,
  RuleId,
  TransactionDefinition,
  TransactionId,
} from "./propagation/mod.ts";

// 🔴 **The three VALUES are deliberately NOT re-exported here — import them from
// `@cfs/core/schemas/propagation` instead** (Tier 1 item 4).
//
// This barrel used to carry `export { aggregates, rules, transactions }`, and
// **176 manager files import the bare `@cfs/core/schemas` barrel**. That pulled
// 161 rule objects — whose `invariant` fields are paragraphs of prose — into a
// browser bundle that reads **none** of them. The JSR npm shim does not declare
// `sideEffects: false`, so Rollup cannot reliably drop it. Measured before
// removing: zero propagation value imports in manager, zero in templates, nine
// in api-cloudrun — so the entire cost was carried for one consumer that never
// asked for it.
//
// ⚠️ **The TYPES above stay, and that is not an inconsistency.** `export type`
// is erased at build, so it costs a bundle nothing; the values are the whole
// weight. Moving the types too would break consumers for no gain.
//
// Do not re-add the values here, and do not re-add named rule/transaction
// symbols either — this block used to re-export 81 of them while
// `propagation/mod.ts` exported 141, so 60 had silently drifted out with nothing
// noticing. One module object per file is the convention now (see
// `propagation/types.ts`), and a hand-maintained list is the defect it removes.

// ── Domain events ───────────────────────────────────────────────────

export type {
  EventEnvelope,
  // Order aggregate
  OrderCreated,
  OrderUpdated,
  OrderStatusChanged,
  OrderCanceled,
  BookingCreated,
  BookingUpdated,
  BookingStatusChanged,
  StockRecalculated,
  // Product aggregate
  ProductCreated,
  ProductUpdated,
  WebshopProductUpdated,
  InventoryLedgerRecalculated,
  // Invoice aggregate
  InvoiceCreated,
  InvoiceIssued,
  InvoiceUpdated,
  InvoiceVoided,
  // Organization aggregate
  OrganizationCreated,
  OrganizationUpdated,
  // Contact aggregate
  ContactCreated,
  ContactUpdated,
  // Store aggregate
  StoreCreated,
  StoreUpdated,
  LocationCreated,
  LocationUpdated,
  LocationTypeCreated,
  LocationTypeUpdated,
  // Transaction aggregate
  TransactionCreated,
  TransactionUpdated,
  OutOfServiceCreated,
  OutOfServiceUpdated,
  // Threads aggregate
  ThreadCreated,
  ThreadUpdated,
  CommentCreated,
  CommentUpdated,
  CommentDeleted,
  // Cards aggregate
  CardCreated,
  CardUpdated,
  CardDeleted,
  ListCreated,
  ListUpdated,
  ListDeleted,
  // Recurrences aggregate
  RecurrenceCreated,
  RecurrenceUpdated,
  RecurrenceDeleted,
  HorizonMaterialized,
  HorizonMaterializedData,
  // Reference data
  TagCreated,
  TagUpdated,
  TagDeleted,
  TrackingCategoryCreated,
  TrackingCategoryUpdated,
  TemplateCreated,
  TemplateUpdated,
  HolidayDatesAdded,
  HolidayDatesDeleted,
  ChartOfAccountsUpdated,
} from "./events/mod.ts";

// ── Union of all Firestore document types ───────────────────────────

import type { AuthAttempt } from "./auth-attempt.ts";
import type { Card } from "./card.ts";
import type { Comment } from "./comment.ts";
import type { Counter } from "./counter.ts";
import type { Booking } from "./booking.ts";
import type { List } from "./list.ts";
import type { Recurrence } from "./recurrence.ts";
import type { CacheGeocodes } from "./cache-geocodes.ts";
import type { ChartOfAccounts } from "./chart-of-accounts.ts";
import type { Contact } from "./contact.ts";
import type { EmailVerification } from "./email-verification.ts";
import type { Fulfillment } from "./fulfillment.ts";
import type { HolidayDates } from "./holiday-dates.ts";
import type { HolidayDefinition } from "./holiday-definition.ts";
import type { HolidaySnapshot } from "./holiday-snapshot.ts";
import type { SettingsDocument } from "./settings.ts";
import type { InventoryLedger } from "./inventory-ledger.ts";
import type { Invite } from "./invite.ts";
import type { Invoice } from "./invoice.ts";
import type { Location } from "./location.ts";
import type { DepartmentType } from "./department-type.ts";
import type { NameSynonym } from "./name-synonym.ts";
import type { LocationType } from "./location-type.ts";
import type { Order } from "./order.ts";
import type { Organization } from "./organization.ts";
import type { OutOfService } from "./out-of-service.ts";
import type { Settlement } from "./settlement.ts";
import type { Supplier } from "./supplier.ts";
import type { Purchase } from "./purchase.ts";
import type { PurchaseReceipt } from "./purchase-receipt.ts";
import type { PurchaseBill, PurchaseCredit } from "./purchase-bill.ts";
import type { CreditNote } from "./credit-note.ts";
import type { Passkey } from "./passkey.ts";
import type { Product } from "./product.ts";
import type { FileDoc } from "./file.ts";
import type { Template } from "./template.ts";
import type { TemplateComponent } from "./template-component.ts";
import type { TemplateVersion } from "./template-version.ts";
import type { RateLimit } from "./rate-limit.ts";
import type { Session } from "./session.ts";
import type { Stock, StockLock } from "./stock.ts";
import type { UnitType } from "./unit.ts";
import type { UnitRoster } from "./unit-roster.ts";
import type { Store } from "./store.ts";
import type { Role } from "./role.ts";
import type { Thread } from "./thread.ts";
import type { Tag } from "./tag.ts";
import type { TaxCode } from "./taxes-code.ts";
import type { TaxRate } from "./taxes-rate.ts";
import type { TaxClass } from "./taxes-class.ts";
import type { PriceFormula } from "./price-formula.ts";
import type { TrackingCategory } from "./tracking-category.ts";
import type { Movement } from "./transaction.ts";
import type { TypesenseConfig } from "./typesense-config.ts";
import type { Activity } from "./activity.ts";
import type { FeedEntry } from "./feed.ts";
import type { User } from "./user.ts";
import type { UserCredentials } from "./user-credentials.ts";
import type { UserFactors } from "./user-factors.ts";
import type { Destination } from "./destination.ts";
import type { WebhookEvent } from "./webhook-event.ts";
import type { WebshopProduct } from "./webshop-product.ts";
import type { XeroAttachment } from "./xero-attachment.ts";
import type { XeroBudget } from "./xero-budget.ts";
import type { XeroSyncState } from "./xero-sync-state.ts";
import type { PreviewRecord } from "./template-preview.ts";
import type {
  McpOAuthAuthorizeRequest,
  McpOAuthClient,
  McpOAuthCode,
  McpOAuthToken,
} from "./mcp-oauth.ts";

/**
 * Union of all Firestore document types. Use with validateBeforeWrite.
 *
 * **`TemplateVersion` and `TemplateComponent` were the only two schema-backed
 * document types missing from this union**, and their absence was the whole
 * reason for 43 `as unknown as SchemaDocType` casts in `api-cloudrun`. The
 * proof it was the union and not the pattern: `Template` IS a member and writes
 * uncast, while its sibling `TemplateComponent` was not and writes cast — same
 * three-collection family, different treatment, no stated reason.
 *
 * Widening is safe by construction rather than by review: there is no
 * discriminant to switch on (these types share no common `type` tag, so a
 * discriminated union over `SchemaDocType` is not expressible), and a
 * workspace-wide grep finds no `Extract<SchemaDocType…>`, no
 * `keyof SchemaDocType` and no exhaustive switch. Every one of the 126
 * references lives in `api-cloudrun`; `manager` and `templates` have none.
 *
 * The one thing it gives up is real and was never a guarantee: `tx.set(ref,
 * templateVersionDoc)` used to be a compile error absent a cast. That caught
 * nothing 51 of 53 doc types were not already free to do, and the runtime guard
 * in `validateBeforeWrite` still rejects every doc/collection mismatch with a
 * `collection/id` label.
 *
 * ⭐ **DERIVED from {@link CollectionDocs}, not written out** (core#44 work item
 * A, landed with Wave 6). It was a hand-maintained 56-member union sitting a few
 * hundred lines above the registry that already knew all of them, so a new
 * collection needed an edit in two places and only ONE of them failed to compile
 * if you forgot.
 *
 * **Measured a no-op before the swap**, non-distributively — `[A] extends [B]`
 * in both directions, with planted negatives to prove the check could still
 * return false. ⚠️ The naive `A extends B ? true : never` does NOT work here: it
 * distributes over the union, so the result is `true | never` and `true` stays
 * assignable to it whatever the members are. That check cannot fail, which is
 * the same shape as the fixed-point guards this package keeps finding.
 */
export type SchemaDocType = CollectionDocs[CollectionName];

// ── Schema record keyed by collection name ─────────────────────────

import { z } from "zod";

import { AuthAttemptSchema } from "./auth-attempt.ts";
import { BookingSchema } from "./booking.ts";
import { CardSchema } from "./card.ts";
import { CommentSchema } from "./comment.ts";
import { ListSchema } from "./list.ts";
import { CounterSchema as CounterSchema_ } from "./counter.ts";
import { CacheGeocodesSchema } from "./cache-geocodes.ts";
import { ChartOfAccountsSchema } from "./chart-of-accounts.ts";
import { ContactSchema } from "./contact.ts";
import { DestinationSchema } from "./destination.ts";
import { EmailVerificationSchema } from "./email-verification.ts";
import { FulfillmentSchema } from "./fulfillment.ts";
import { HolidayDatesSchema } from "./holiday-dates.ts";
import { HolidayDefinitionSchema } from "./holiday-definition.ts";
import { HolidaySnapshotSchema } from "./holiday-snapshot.ts";
import { SettingsSchema } from "./settings.ts";
import { InventoryLedgerSchema } from "./inventory-ledger.ts";
import { InviteSchema } from "./invite.ts";
import { InvoiceSchema } from "./invoice.ts";
import { LocationSchema } from "./location.ts";
import { DepartmentTypeSchema } from "./department-type.ts";
import { NameSynonymSchema } from "./name-synonym.ts";
import { LocationTypeSchema } from "./location-type.ts";
import { OrderSchema } from "./order.ts";
import { OrganizationSchema } from "./organization.ts";
import { OutOfServiceSchema } from "./out-of-service.ts";
import { SettlementSchema } from "./settlement.ts";
import { SupplierSchema } from "./supplier.ts";
import { PurchaseSchema } from "./purchase.ts";
import { PurchaseReceiptSchema } from "./purchase-receipt.ts";
import { PurchaseBillSchema, PurchaseCreditSchema } from "./purchase-bill.ts";
import { CreditNoteSchema } from "./credit-note.ts";
import { PasskeySchema } from "./passkey.ts";
import { ProductSchema } from "./product.ts";
import { FileSchema as FileSchema_ } from "./file.ts";
import { TemplateSchema as TemplateSchema_ } from "./template.ts";
import { TemplateVersionSchema as TemplateVersionSchema_ } from "./template-version.ts";
import { TemplateComponentSchema as TemplateComponentSchema_ } from "./template-component.ts";
import { RateLimitSchema } from "./rate-limit.ts";
import { RecurrenceSchema } from "./recurrence.ts";
import { RoleSchema } from "./role.ts";
import { SessionSchema } from "./session.ts";
import { StockLockSchema, StockSchema } from "./stock.ts";
import { UnitSchema } from "./unit.ts";
import { UnitRosterSchema } from "./unit-roster.ts";
import { StoreSchema } from "./store.ts";
import { TagSchema } from "./tag.ts";
import { TaxCodeSchema as TaxCodeSchema_ } from "./taxes-code.ts";
import { TaxRateSchema as TaxRateSchema_ } from "./taxes-rate.ts";
import { TaxClassSchema as TaxClassSchema_ } from "./taxes-class.ts";
import { PriceFormulaSchema as PriceFormulaSchema_ } from "./price-formula.ts";
import { ThreadSchema } from "./thread.ts";
import { TrackingCategorySchema } from "./tracking-category.ts";
import { MovementSchema } from "./transaction.ts";
import { UserSchema } from "./user.ts";
import { UserCredentialsSchema } from "./user-credentials.ts";
import { UserFactorsSchema } from "./user-factors.ts";
import { TypesenseConfigSchema } from "./typesense-config.ts";
import { ActivitySchema } from "./activity.ts";
import { FeedEntrySchema } from "./feed.ts";
import { WebhookEventSchema as WebhookEventSchema_ } from "./webhook-event.ts";
import { WebshopProductSchema } from "./webshop-product.ts";
import { XeroAttachmentSchema as XeroAttachmentSchema_ } from "./xero-attachment.ts";
import { XeroBudgetSchema as XeroBudgetSchema_ } from "./xero-budget.ts";
import { XeroSyncStateSchema as XeroSyncStateSchema_ } from "./xero-sync-state.ts";
import { PreviewRecordSchema as PreviewRecordSchema_ } from "./template-preview.ts";
import {
  McpOAuthAuthorizeRequestSchema as McpOAuthAuthorizeRequestSchema_,
  McpOAuthClientSchema as McpOAuthClientSchema_,
  McpOAuthCodeSchema as McpOAuthCodeSchema_,
  McpOAuthTokenSchema as McpOAuthTokenSchema_,
} from "./mcp-oauth.ts";

/**
 * The ONE place a collection name is bound to its document type.
 *
 * `schemas` below is annotated by a mapped type over this interface, so the two
 * cannot drift: a key here with no entry there is an error at the object
 * literal, and an entry there with no key here is an excess property. That is
 * the compiler enforcing the parity — not a test that can go stale, and not the
 * "parity assertion between two hand-maintained lists" the workspace rules warn
 * about. It fails at `deno task check`.
 *
 * ⚠️ **Both halves are written out explicitly, and that is deliberate.** JSR's
 * npm declaration emit is SYNTACTIC — it writes declarations without running
 * inference — so a type it has to COMPUTE from an initializer can publish
 * wrongly to npm consumers while Deno consumers, this suite, `deno task check`
 * and `deno publish --dry-run` all agree with the source. That is core#43: nine
 * `as const` members emitted as one, and 57 phantom type errors on manager's
 * next pin bump. An interface and a written mapped-type annotation are text the
 * emitter copies verbatim, so neither needs expanding.
 *
 * ⚠️ Measured 2026-08-14, because the obvious reasoning is wrong: the
 * inference-requiring form (`= {…} satisfies Record<string, z.ZodType>` plus
 * `keyof typeof`) **also passes** `deno publish --dry-run`'s slow-types check.
 * Passing that check is NOT evidence the emit is right. The explicit form is
 * chosen because it needs no expansion at all, which is a reasoned preference
 * rather than a measured one.
 *
 * ⚠️ The line above used to add *"core#44 closed as 'no post-publish declaration
 * gate', so nothing here can see a wrong published declaration."* **That is no
 * longer true**: core#44 reopened on a second divergence and
 * `deno task check:declarations` now runs `isolatedDeclarations` over all of
 * `src/`. It is still not a check of JSR's *emitter* — it is a conservative
 * over-approximation of it — so "passing does not prove the emit is right"
 * survives; what does not survive is "nothing can see it".
 *
 * Singular and plural both appear because the registry has always carried both.
 * ⚠️ The singular half may be vestigial — there are zero literal `schemas["order"]`
 * -style lookups across api-cloudrun, manager and templates, and every call site
 * found passes a plural or the literal `"events"`. Removing them would halve this
 * file's hand-written surface, but it is a breaking change to a published API and
 * wants the dynamic callers' domain established first. Not folded in here.
 */
export interface CollectionDocs {
  activity: Activity;
  activities: Activity;
  "feed-entry": FeedEntry;
  "feed-entries": FeedEntry;
  "auth-attempts": AuthAttempt;
  booking: Booking;
  bookings: Booking;
  card: Card;
  cards: Card;
  counter: Counter;
  counters: Counter;
  "cache-geocodes": CacheGeocodes;
  "chart-of-accounts": ChartOfAccounts;
  comment: Comment;
  comments: Comment;
  contact: Contact;
  contacts: Contact;
  destination: Destination;
  destinations: Destination;
  "email-verification": EmailVerification;
  "email-verifications": EmailVerification;
  // No singular alias: `file` names nothing.
  files: FileDoc;
  "holiday-dates": HolidayDates;
  dates: HolidayDates;
  "holiday-definition": HolidayDefinition;
  "holiday-definitions": HolidayDefinition;
  "holiday-snapshot": HolidaySnapshot;
  settings: SettingsDocument;
  "inventory-ledger": InventoryLedger;
  "inventory-ledgers": InventoryLedger;
  invite: Invite;
  invites: Invite;
  invoice: Invoice;
  invoices: Invoice;
  list: List;
  lists: List;
  location: Location;
  locations: Location;
  "location-type": LocationType;
  "location-types": LocationType;
  "department-type": DepartmentType;
  "department-types": DepartmentType;
  "name-synonym": NameSynonym;
  "name-synonyms": NameSynonym;
  order: Order;
  orders: Order;
  fulfillment: Fulfillment;
  fulfillments: Fulfillment;
  organization: Organization;
  organizations: Organization;
  "out-of-service": OutOfService;
  passkeys: Passkey;
  product: Product;
  products: Product;
  template: Template;
  templates: Template;
  "templates-versions": TemplateVersion;
  "template-components": TemplateComponent;
  "rate-limit": RateLimit;
  "rate-limits": RateLimit;
  recurrence: Recurrence;
  recurrences: Recurrence;
  role: Role;
  roles: Role;
  session: Session;
  sessions: Session;
  "credit-note": CreditNote;
  "credit-notes": CreditNote;
  settlement: Settlement;
  settlements: Settlement;
  supplier: Supplier;
  suppliers: Supplier;
  purchase: Purchase;
  purchases: Purchase;
  "purchase-receipt": PurchaseReceipt;
  "purchase-receipts": PurchaseReceipt;
  "purchase-bill": PurchaseBill;
  "purchase-bills": PurchaseBill;
  "purchase-credit": PurchaseCredit;
  "purchase-credits": PurchaseCredit;
  stock: Stock;
  "stock-lock": StockLock;
  "stock-locks": StockLock;
  store: Store;
  stores: Store;
  tag: Tag;
  tags: Tag;
  // No singular aliases (api-cloudrun#993): "taxes-code" names nothing.
  "taxes-codes": TaxCode;
  "taxes-rates": TaxRate;
  "taxes-classes": TaxClass;
  "price-formula": PriceFormula;
  "price-formulas": PriceFormula;
  thread: Thread;
  threads: Thread;
  "tracking-category": TrackingCategory;
  "tracking-categories": TrackingCategory;
  transaction: Movement;
  transactions: Movement;
  unit: UnitType;
  units: UnitType;
  "unit-roster": UnitRoster;
  "unit-rosters": UnitRoster;
  user: User;
  users: User;
  "user-credentials": UserCredentials;
  "user-factors": UserFactors;
  "webhook-event": WebhookEvent;
  "webhook-events": WebhookEvent;
  events: WebhookEvent;
  "webshop-product": WebshopProduct;
  "webshop-products": WebshopProduct;
  "typesense-config": TypesenseConfig;
  typesense: TypesenseConfig;
  // No singular alias: "xero-attachment" names nothing.
  "xero-attachments": XeroAttachment;
  "xero-budget": XeroBudget;
  "xero-sync": XeroSyncState;
  template_previews: PreviewRecord;
  "mcp-oauth-clients": McpOAuthClient;
  "mcp-oauth-authorize-requests": McpOAuthAuthorizeRequest;
  "mcp-oauth-codes": McpOAuthCode;
  "mcp-oauth-tokens": McpOAuthToken;
}

/** Every collection name the registry answers for. */
export type CollectionName = keyof CollectionDocs;

/**
 * The stored document type for a collection.
 *
 * Reads {@link CollectionDocs} directly rather than going through
 * `z.infer<typeof schemas[C]>` — one less thing for the declaration emit to
 * expand, on the one surface this package cannot verify locally.
 */
export type DocFor<C extends CollectionName> = CollectionDocs[C];

/** All document schemas keyed by singular and plural collection names. */
const schemasTyped: { [C in CollectionName]: z.ZodType<CollectionDocs[C]> } = {
  "activity": ActivitySchema, "activities": ActivitySchema,
  "feed-entry": FeedEntrySchema, "feed-entries": FeedEntrySchema,
  "auth-attempts": AuthAttemptSchema,
  "booking": BookingSchema, "bookings": BookingSchema,
  "card": CardSchema, "cards": CardSchema,
  "counter": CounterSchema_, "counters": CounterSchema_,
  "cache-geocodes": CacheGeocodesSchema,
  "chart-of-accounts": ChartOfAccountsSchema,
  "comment": CommentSchema, "comments": CommentSchema,
  "contact": ContactSchema, "contacts": ContactSchema,
  "destination": DestinationSchema, "destinations": DestinationSchema,
  "email-verification": EmailVerificationSchema, "email-verifications": EmailVerificationSchema,
  "files": FileSchema_,
  "holiday-dates": HolidayDatesSchema,
  // `holiday-dates` is now the live top-level collection. `dates` is a retained
  // legacy alias for the old `config/{id}/dates` subcollection (migrated to
  // top-level + deleted 2026-06); kept only so historical tooling that resolves
  // that key still validates against HolidayDatesSchema.
  "dates": HolidayDatesSchema,
  "holiday-definition": HolidayDefinitionSchema, "holiday-definitions": HolidayDefinitionSchema,
  "holiday-snapshot": HolidaySnapshotSchema,
  "settings": SettingsSchema,
  "inventory-ledger": InventoryLedgerSchema, "inventory-ledgers": InventoryLedgerSchema,
  "invite": InviteSchema, "invites": InviteSchema,
  "invoice": InvoiceSchema, "invoices": InvoiceSchema,
  "list": ListSchema, "lists": ListSchema,
  "location": LocationSchema, "locations": LocationSchema,
  "location-type": LocationTypeSchema, "location-types": LocationTypeSchema,
  "department-type": DepartmentTypeSchema, "department-types": DepartmentTypeSchema,
  "name-synonym": NameSynonymSchema, "name-synonyms": NameSynonymSchema,
  "order": OrderSchema, "orders": OrderSchema,
  "fulfillment": FulfillmentSchema, "fulfillments": FulfillmentSchema,
  "organization": OrganizationSchema, "organizations": OrganizationSchema,
  "out-of-service": OutOfServiceSchema,
  "passkeys": PasskeySchema,
  "product": ProductSchema, "products": ProductSchema,
  "template": TemplateSchema_, "templates": TemplateSchema_,
  "templates-versions": TemplateVersionSchema_,
  "template-components": TemplateComponentSchema_,
  "rate-limit": RateLimitSchema, "rate-limits": RateLimitSchema,
  "recurrence": RecurrenceSchema, "recurrences": RecurrenceSchema,
  "role": RoleSchema, "roles": RoleSchema,
  "session": SessionSchema, "sessions": SessionSchema,
  "credit-note": CreditNoteSchema, "credit-notes": CreditNoteSchema,
  "settlement": SettlementSchema, "settlements": SettlementSchema,
  "supplier": SupplierSchema, "suppliers": SupplierSchema,
  "purchase": PurchaseSchema, "purchases": PurchaseSchema,
  "purchase-receipt": PurchaseReceiptSchema, "purchase-receipts": PurchaseReceiptSchema,
  "purchase-bill": PurchaseBillSchema, "purchase-bills": PurchaseBillSchema,
  "purchase-credit": PurchaseCreditSchema, "purchase-credits": PurchaseCreditSchema,
  // `stock` is both the singular and the plural, so it takes one key rather than
  // the usual pair. `stock-locks` gets the pair like everything else.
  "stock": StockSchema,
  "stock-lock": StockLockSchema, "stock-locks": StockLockSchema,
  "store": StoreSchema, "stores": StoreSchema,
  "tag": TagSchema, "tags": TagSchema,
  "taxes-codes": TaxCodeSchema_,
  "taxes-rates": TaxRateSchema_,
  "taxes-classes": TaxClassSchema_,
  "price-formula": PriceFormulaSchema_, "price-formulas": PriceFormulaSchema_,
  "thread": ThreadSchema, "threads": ThreadSchema,
  "tracking-category": TrackingCategorySchema, "tracking-categories": TrackingCategorySchema,
  "transaction": MovementSchema, "transactions": MovementSchema,
  "unit": UnitSchema, "units": UnitSchema,
  "unit-roster": UnitRosterSchema, "unit-rosters": UnitRosterSchema,
  "user": UserSchema, "users": UserSchema,
  "user-credentials": UserCredentialsSchema,
  "user-factors": UserFactorsSchema,
  "webhook-event": WebhookEventSchema_, "webhook-events": WebhookEventSchema_,
  // `events` is the inbound-webhook idempotency subcollection webhooks/{service}/events.
  "events": WebhookEventSchema_,
  "webshop-product": WebshopProductSchema, "webshop-products": WebshopProductSchema,
  "typesense-config": TypesenseConfigSchema, "typesense": TypesenseConfigSchema,
  "xero-attachments": XeroAttachmentSchema_,
  // Singleton `xero-budget/current` — the persisted daily-quota snapshot the
  // Xero gate reads pre-flight. Deliberately NOT a `config/…` doc: `config` is
  // in api-cloudrun's UNVALIDATED_COLLECTIONS, which would exempt it from
  // validateBeforeWrite.
  "xero-budget": XeroBudgetSchema_,
  // Sidecar `orders/{uid}/xero-sync/state` — the last-successfully-pushed hash
  // the order eventarc fan-out gates its quote enqueue on.
  "xero-sync": XeroSyncStateSchema_,
  "template_previews": PreviewRecordSchema_,
  "mcp-oauth-clients": McpOAuthClientSchema_,
  "mcp-oauth-authorize-requests": McpOAuthAuthorizeRequestSchema_,
  "mcp-oauth-codes": McpOAuthCodeSchema_,
  "mcp-oauth-tokens": McpOAuthTokenSchema_,
};

/**
 * All document schemas keyed by singular and plural collection names.
 *
 * ⚠️ **PRECISE as of beta.170 — indexing it with a bare `string` is now a
 * compile error, and that is the point.** It was `Record<string, z.ZodType>`
 * through beta.169 while every consumer still reached it with a runtime string.
 * Flipping it earlier would have broken api-cloudrun, manager and templates on
 * their next pin bump, so the migration went first and the flip went last:
 * every one of those call sites now narrows through {@link isCollectionName}
 * and reads {@link schemaFor}, and each repo was verified clean against this
 * exact annotation BEFORE it landed here (api by a `file://` pin across all 26
 * subpaths, manager by patching its installed declaration, templates by holding
 * zero references at all).
 *
 * What the precision buys is not the lookup type — it is that a **key nothing
 * declares** stops compiling. `schemas["packing_lsits"]` was `undefined` at
 * runtime and silently well-typed; it is now `TS7053`/`TS2339` at the call site.
 *
 * The object is unchanged — this is the same value as {@link schemasTyped},
 * exported once. There is no second table to drift.
 */
export const schemas: { [C in CollectionName]: z.ZodType<CollectionDocs[C]> } = schemasTyped;

/**
 * The schema for a collection known at compile time, typed to its document.
 *
 * The precise counterpart to {@link schemas} — use it wherever the collection is
 * a literal, and the return type carries the document type instead of
 * `z.ZodType<unknown>`. Return type written out rather than inferred: this is
 * exported, and the declaration emit is the one surface this package cannot
 * verify locally (see {@link CollectionDocs}).
 */
export function schemaFor<C extends CollectionName>(collection: C): z.ZodType<CollectionDocs[C]> {
  return schemasTyped[collection];
}

/**
 * Narrow a runtime string to a known collection name.
 *
 * The bridge for the call sites that genuinely start from a string — a Firestore
 * path segment, a route param, a Typesense alias. Most already ran a `if
 * (!schema)` check and threw or returned a default; this lets that SAME check
 * also narrow the type, so the runtime guard they already had starts paying for
 * itself at compile time instead of being duplicated by one.
 */
export function isCollectionName(name: string): name is CollectionName {
  return Object.hasOwn(schemasTyped, name);
}

// Defined here (not in display-defaults.ts) to avoid a circular dependency.
// Firestore display defaults live in Zod's .meta() registry, so we need the
// `schemas` record above to extract them. display-defaults.ts is re-exported
// by this file, so importing `schemas` from there would hit a TDZ error.
import type { FirestoreDisplayDefaults } from "./display-defaults.ts";

/** Display defaults for every Firestore collection, derived from schema meta. */
export const firestoreDisplayDefaults: Record<string, FirestoreDisplayDefaults> =
  Object.fromEntries(
    Object.entries(schemas)
      .map(([key, schema]) => {
        const meta = z.globalRegistry.get(schema) as
          | { displayDefaults?: FirestoreDisplayDefaults }
          | undefined;
        return [key, meta?.displayDefaults] as const;
      })
      .filter((entry): entry is [string, FirestoreDisplayDefaults] => entry[1] != null),
  );

// ── Declared table columns ─────────────────────────────────────────
//
// Bound here for the same reason as `firestoreDisplayDefaults`: the derivation
// is pure and lives in display-columns.ts, but it needs the `schemas` record
// above, which is defined in this file. Memoized because both walks allocate
// and a table asks for its columns on every render.

import {
  buildFirestoreColumns,
  buildTypesenseColumns,
  type DisplayTableColumn,
} from "./display-columns.ts";
import { typesenseSchemas } from "./typesense/mod.ts";

export type { CellKind, DisplayTableColumn } from "./display-columns.ts";
export { TYPESENSE_ROLLUP_COLUMNS } from "./display-columns.ts";

const firestoreColumnCache = new Map<string, DisplayTableColumn[]>();

/**
 * Columns a Firestore document surface offers for `collection` — every field
 * the schema annotates `column: true`. `[]` for an unregistered collection.
 */
export function getFirestoreColumns(collection: string): DisplayTableColumn[] {
  const hit = firestoreColumnCache.get(collection);
  if (hit) return hit;
  // Narrowed rather than looked up loosely: this returns `[]` for an
  // unregistered collection either way, so the guard costs nothing and the
  // lookup below is precise.
  const columns = isCollectionName(collection) ? buildFirestoreColumns(schemasTyped[collection]) : [];
  firestoreColumnCache.set(collection, columns);
  return columns;
}

const typesenseColumnCache = new Map<string, DisplayTableColumn[]>();

/**
 * Columns a Typesense surface offers for `alias` — the annotated set
 * intersected with the fields that collection actually indexes, plus its
 * computed rollups. `[]` for an unknown alias.
 */
export function getTypesenseColumns(alias: string): DisplayTableColumn[] {
  const hit = typesenseColumnCache.get(alias);
  if (hit) return hit;
  const config = typesenseSchemas[alias as keyof typeof typesenseSchemas];
  // `firestoreCollection` is a `CollectionName`, so the lookup cannot miss.
  // Reads `schemasTyped` directly rather than the loose view (api-cloudrun#444).
  const schema = config ? schemasTyped[config.firestoreCollection] : undefined;
  const columns = config && schema ? buildTypesenseColumns(schema, config) : [];
  typesenseColumnCache.set(alias, columns);
  return columns;
}

// ── Operator free-text `query_by` ──────────────────────────────────

const coverCache = new Map<string, DisplayTableColumn | null>();

/**
 * The declared column that **covers** an indexed field: the field itself if it
 * is a column, otherwise the longest column key it sits beneath.
 *
 * A column names an entity, and the index's sub-fields of that entity belong to
 * it. `organizations.contacts` is one column rendering a joined name, and the
 * index carries `contacts.first_name` / `contacts.last_name` / `contacts.roles`
 * separately — those are how you *search* for the org whose contact is Andrea,
 * and they take their heading from the column above them. Same for
 * `created_by.uid`, which is a facet under the `created_by` column.
 *
 * This is what keeps the search and filter surfaces from shrinking to the column
 * surface. Gating them on exact column membership alone lost contact-name search
 * on organizations, orders and fulfillments, and the created-by facet everywhere.
 */
export function coveringColumn(alias: string, fieldName: string): DisplayTableColumn | null {
  const cacheKey = `${alias}::${fieldName}`;
  const hit = coverCache.get(cacheKey);
  if (hit !== undefined) return hit;
  let best: DisplayTableColumn | null = null;
  for (const col of getTypesenseColumns(alias)) {
    if (col.key === fieldName) {
      best = col;
      break;
    }
    if (fieldName.startsWith(`${col.key}.`) && (!best || col.key.length > best.key.length)) best = col;
  }
  coverCache.set(cacheKey, best);
  return best;
}

/**
 * The **operator** free-text `query_by` for a Typesense alias — the covered
 * string fields that are not facets, plus the facets that opt in with
 * `text: true`. `""` for an unknown alias.
 *
 * Facets are excluded by default because they are the *filter* surface: a
 * status facet already narrows by exact value, and folding it into full-text
 * search makes every query match every row whose status merely contains the
 * term. A facet holding human text rather than a vocabulary — a tag name, a
 * contact's name — declares `text: true` (`typesense/types.ts`) and is searched
 * as well as filtered.
 *
 * What the coverage rule keeps out: `items.path` (a uuid chain) and
 * `items.price.taxes.type` and its siblings (the `percent`/`flat`
 * discriminators — every order matches "percent").
 *
 * ⚠️ **api-cloudrun's `deriveQueryBy` (`api-cloudrun/src/lib/searchableCollections.ts`)
 * is a DIFFERENT rule on purpose**: every indexed string field, facets and uids
 * included, because its caller is an ad-hoc MCP/agent search that wants recall
 * (a product by uid, an order by a status word). Do not point it here without
 * deciding that agent search should narrow.
 */
export function getQueryByStringFields(alias: string): string {
  const config = typesenseSchemas[alias as keyof typeof typesenseSchemas];
  if (!config) return "";
  return config.schema.fields
    .filter((f) => (f.type === "string" || f.type === "string[]") && (!f.facet || f.text) && coveringColumn(alias, f.name))
    .map((f) => f.name)
    .join(",");
}

/**
 * The `query_by` for a query with no letters in it — the `_str` mirrors, which
 * carry numbers (and rendered money) as searchable text, and `phones_str`. `""`
 * for an unknown alias.
 *
 * A query that reads as a phone number goes through `phoneSearchQuery`
 * (`utils/phone.ts`) first, because `phones_str` holds digits alone.
 */
export function getQueryByNumberFields(alias: string): string {
  const config = typesenseSchemas[alias as keyof typeof typesenseSchemas];
  if (!config) return "";
  return config.schema.fields
    .filter((f) => (f.type === "string" || f.type === "string[]") && f.name.endsWith("_str"))
    .map((f) => f.name)
    .join(",");
}

// ── Template schema fields (static, generated) ─────────────────────

export type { SchemaField } from "./template-schema-fields.generated.ts";
export { templateSchemaFields } from "./template-schema-fields.generated.ts";

// ── Template helper catalogue (static, generated) ──────────────────

export type { TemplateHelperEntry } from "./template-helpers.generated.ts";
export { templateHelpers } from "./template-helpers.generated.ts";

// ── Template render context (which `it.*` namespaces a template gets) ──

export { TEMPLATE_COLLECTION_SCHEMAS, templateSchemaFor } from "./template-schemas.ts";

export type { TemplateCollectionType } from "./template-context.ts";
export {
  ALWAYS_ON_UTIL_NAMESPACES,
  availableUtilNamespaces,
  TEMPLATE_COLLECTION_UTILS,
  TEMPLATE_LIB_GLOBALS,
  TEMPLATE_SCALAR_GLOBALS,
} from "./template-context.ts";

export { HireRow, type HireRowType, HireShare, HireShares, hireSharesIssue, type HireShareType } from "./hire.ts";
