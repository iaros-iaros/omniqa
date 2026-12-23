export const engine = "device" as const;
export { BROWSER_APPS, browserOf, connectDevice, clientConfig, DEFAULT_TOKEN_ENV } from "./client.ts";
export type { DeviceClient, DeviceNode, DeviceRect, DeviceSnapshotResult, DeviceDoctorResult, DeviceInfo, ConnectOptions } from "./client.ts";
export { createDeviceEngine, mapSnapshot, rowNodes, nodeKey, kindOf, labelOf, stableLabel, fingerprintOf, treePath, matches, describeNode, findNode, nodeOf, resolveDeviceTarget, screenBox, pointProblem } from "./engine.ts";
export { describeRow, findRow } from "./seen.ts";
export type { Row } from "./seen.ts";
export type { DeviceSnapshot, DeviceSnapshotElement, DeviceEngine, DeviceEngineOptions } from "./engine.ts";
export { checkDevice } from "./doctor.ts";
export type { DeviceCheck, DeviceProjectLike, DoctorDeps } from "./doctor.ts";
