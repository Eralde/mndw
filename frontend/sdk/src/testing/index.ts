/** @module @mndw/sdk/testing */
export {createTestI18n} from './i18n.js';
export type {TestCatalog, TestI18n} from './i18n.js';
export {createTestPluginContext} from './plugin-context.js';
export type {TestPluginContext, TestPluginContextOptions, TestPluginToastCall, TestTileSize} from './plugin-context.js';
export {clearBody, nonNull, shadowOf, shadowQuery, shadowQueryAll} from './dom.js';
export {installDomObserverStubs} from './observers.js';
export {createTestOverlay} from './overlay.js';
export type {
  TestOverlay,
  TestOverlayConfirm,
  TestOverlayLayer,
  TestOverlayLayerOptions,
  TestOverlayOptions,
} from './overlay.js';
export {createTestBackend, testBackendErrors} from './backend.js';
export type {
  TestBackend,
  TestBackendCall,
  TestBackendHttpCall,
  TestBackendOptions,
  TestBackendReply,
  TestBackendRoute,
  TestBackendSocketCall,
  TestBackendSocketReply,
  TestBackendSocketRoute,
  TestBackendStatusCall,
  TestBackendStatusReply,
  TestBackendStatusRoute,
} from './backend.js';
export {createTestInterfaceReplies} from './interfaces.js';
export type {TestInterfaceRepliesInput, TestInterfaces, TestInterfacesOptions} from './interfaces.js';
export type {TestClients, TestClientsOptions, TestClientsState} from './clients.js';
export type {
  TestCounterBucket,
  TestGaugeBucket,
  TestHistory,
  TestHistoryCounterSeries,
  TestHistoryEventSeries,
  TestHistoryGaugeSeries,
  TestHistoryOptions,
  TestHistorySeries,
} from './history.js';
export type {TestMws, TestMwsOptions, TestMwsState} from './mws.js';
export type {TestPolicies, TestPoliciesOptions} from './policies.js';
export {createTestPluginStorage} from './storage.js';
export type {TestPluginStorageOptions} from './storage.js';
export {createTestRci} from './rci.js';
export type {TestRci, TestRciAnswer, TestRciAnswerFunction, TestRciReply, TestRciRequest} from './rci.js';
export {TestUnexpectedRequestError} from './unexpected-request.js';
