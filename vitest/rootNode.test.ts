/**
 * @file vitest/rootNode.test.ts
 * @description This file contains the tests for the addRootNodeCamera() helper.
 * @author Luca Liguori
 * @contributor Ludovic BOUÉ
 */

const NAME = 'RootNode';
const MATTER_PORT = 6007;
const MATTER_CREATE_ONLY = true;

import type { MatterbridgeEndpoint } from 'matterbridge';
import { MATTER_EPOCH_US, MatterbridgeTimeSynchronizationServer, MatterbridgeTlsCertificateManagementServer, MatterbridgeTlsClientManagementServer } from 'matterbridge/behaviors';
import { Camera } from 'matterbridge/devices/camera';
import { DescriptorServer, PowerSourceServer, TlsCertificateManagementServer, TlsClientManagementServer } from 'matterbridge/matter/behaviors';
import { PowerSource, TimeSynchronization } from 'matterbridge/matter/clusters';
import { DeviceTypeId, EndpointNumber } from 'matterbridge/matter/types';
import {
  createServerNode,
  createTestEnvironment,
  destroyTestEnvironment,
  flushServerNode,
  loggerErrorSpy,
  loggerFatalSpy,
  loggerWarnSpy,
  server,
  setupTest,
  startServerNode,
  stopServerNode,
} from 'matterbridge/test-utils/vitest';

import { addRootNodeCamera, RootPowerSourceServer } from '../src/rootNode.js';

await setupTest(NAME);

describe('addRootNodeCamera', () => {
  beforeAll(async () => {
    // Setup the Matter test environment
    await createTestEnvironment();

    // Create the server node acting as the Camera device's own Root Node
    await createServerNode(MATTER_PORT);

    // Start the server node if not in create-only mode
    if (!MATTER_CREATE_ONLY) await startServerNode();
  });

  beforeEach(() => {
    // Clear all mocks
    vi.clearAllMocks();
  });

  afterEach(() => {
    // No errors logged during tests
    expect(loggerWarnSpy).not.toHaveBeenCalled();
    expect(loggerErrorSpy).not.toHaveBeenCalled();
    expect(loggerFatalSpy).not.toHaveBeenCalled();
  });

  afterAll(async () => {
    // Stop or flush the server node depending on the create-only mode
    if (MATTER_CREATE_ONLY) await flushServerNode();
    else await stopServerNode();
    // Destroy the Matter test environment
    await destroyTestEnvironment();
    // Restore all mocks
    vi.restoreAllMocks();
  });

  it('should throw if device.serverNode is not set', async () => {
    const device = new Camera('Root Node Camera No Server', 'ROOTNODE-NOSERVER');
    expect(device.serverNode).toBeUndefined();
    await expect(addRootNodeCamera(device)).rejects.toThrow(
      `addRootNodeCamera requires device.serverNode to be set: register the device with mode: 'server' before calling this helper.`,
    );
  });

  it('should keep the Power Source that Matterbridge already added to the Root Node', async () => {
    // Matterbridge adds a Wired Power Source to the Root Node of every server node with --root-camera or MATTERBRIDGE_CHIP_TEST
    const require = vi.fn();
    const stateOf = vi.fn(() => ({ clientList: [] }));
    const setStateOf = vi.fn(async () => {});
    const device = new Camera('Root Node Camera Power Source', 'ROOTNODE-POWERSOURCE');
    device.serverNode = {
      behaviors: { supported: { powerSource: PowerSourceServer.with(PowerSource.Feature.Wired) }, require },
      stateOf,
      setStateOf,
    } as unknown as MatterbridgeEndpoint['serverNode'];

    expect(await addRootNodeCamera(device)).toBe(device);

    expect(require.mock.calls.map(([type]) => type)).toEqual([
      MatterbridgeTimeSynchronizationServer,
      MatterbridgeTlsCertificateManagementServer,
      MatterbridgeTlsClientManagementServer,
    ]);
    expect(setStateOf).toHaveBeenCalledWith(DescriptorServer, { clientList: [TimeSynchronization.id] });
  });

  it.each([
    ['timeSynchronization', MatterbridgeTimeSynchronizationServer],
    ['tlsCertificateManagement', MatterbridgeTlsCertificateManagementServer],
    ['tlsClientManagement', MatterbridgeTlsClientManagementServer],
  ] as const)('should preserve the existing %s server while adding missing servers', async (id, behavior) => {
    const require = vi.fn();
    const stateOf = vi.fn(() => ({ clientList: [TimeSynchronization.id] }));
    const setStateOf = vi.fn(async () => {});
    const device = new Camera('Root Node Existing Server', 'ROOTNODE-EXISTING');
    device.serverNode = {
      behaviors: { supported: { powerSource: PowerSourceServer.with(PowerSource.Feature.Wired), [id]: behavior }, require },
      stateOf,
      setStateOf,
    } as unknown as MatterbridgeEndpoint['serverNode'];

    expect(await addRootNodeCamera(device)).toBe(device);
    expect(require.mock.calls.map(([type]) => type)).toEqual(
      [MatterbridgeTimeSynchronizationServer, MatterbridgeTlsCertificateManagementServer, MatterbridgeTlsClientManagementServer].filter((type) => type !== behavior),
    );
    expect(setStateOf).not.toHaveBeenCalled();
  });

  it('should configure the Root Node of a mode: server Camera device', async () => {
    const device = new Camera('Root Node Camera', 'ROOTNODE-CAMERA');
    device.serverNode = server;

    expect(await addRootNodeCamera(device)).toBe(device);

    // RootPowerSourceServer acquires the Descriptor lock asynchronously, so the Power Source device type and cluster are
    // added in the same transaction without the `synchronous-transaction-conflict` with the Descriptor reactor.
    expect(server.behaviors.has(RootPowerSourceServer)).toBe(true);
    expect(server.behaviors.optionsFor(RootPowerSourceServer)).toEqual({
      status: PowerSource.PowerSourceStatus.Active,
      order: 0,
      description: 'AC Power',
      endpointList: [EndpointNumber(0)],
      wiredCurrentType: PowerSource.WiredCurrentType.Ac,
    });

    // Force construction of the dynamically required behaviors: root.behaviors.require() only builds their backing
    // immediately when the type is `early`; otherwise construction is deferred until something accesses the behavior.
    await server.act(async (agent) => {
      await agent.load(RootPowerSourceServer);
      await agent.load(MatterbridgeTimeSynchronizationServer);
      await agent.load(MatterbridgeTlsCertificateManagementServer);
      await agent.load(MatterbridgeTlsClientManagementServer);
      expect(agent.get(MatterbridgeTlsCertificateManagementServer)).toBeInstanceOf(MatterbridgeTlsCertificateManagementServer);
      expect(agent.get(MatterbridgeTlsCertificateManagementServer)).toBeInstanceOf(TlsCertificateManagementServer);
      expect(agent.get(MatterbridgeTlsClientManagementServer)).toBeInstanceOf(MatterbridgeTlsClientManagementServer);
      expect(agent.get(MatterbridgeTlsClientManagementServer)).toBeInstanceOf(TlsClientManagementServer);
    });

    // The Root Node lists the Power Source device type, the Time Synchronization client cluster, and reports the Wired Power Source
    expect(server.stateOf(DescriptorServer).deviceTypeList.map((dt) => dt.deviceType)).toEqual([DeviceTypeId(0x0016), DeviceTypeId(0x0011)]);
    expect(server.stateOf(DescriptorServer).clientList).toContain(TimeSynchronization.id);
    expect(server.stateOf(RootPowerSourceServer).status).toBe(PowerSource.PowerSourceStatus.Active);
    expect(server.stateOf(RootPowerSourceServer).wiredCurrentType).toBe(PowerSource.WiredCurrentType.Ac);

    // The Time Synchronization server reports the host clock
    const timeSyncState = server.stateOf(MatterbridgeTimeSynchronizationServer);
    expect(timeSyncState.utcTime).not.toBeNull();
    expect(timeSyncState.granularity).toBe(TimeSynchronization.Granularity.MillisecondsGranularity);
    expect(timeSyncState.timeSource).toBe(TimeSynchronization.TimeSource.Unknown);
    expect(timeSyncState.timeZoneDatabase).toBe(TimeSynchronization.TimeZoneDatabase.None);
    expect(timeSyncState.timeZone).toEqual([{ offset: 0, validAt: MATTER_EPOCH_US }]);
    expect(timeSyncState.timeZoneListMaxSize).toBe(2);
    expect(timeSyncState.dstOffsetListMaxSize).toBe(2);

    const tlsCertificateState = server.stateOf(MatterbridgeTlsCertificateManagementServer);
    expect(tlsCertificateState.maxRootCertificates).toBe(5);
    expect(tlsCertificateState.maxClientCertificates).toBe(5);
    expect(tlsCertificateState.provisionedRootCertificates).toEqual([]);
    expect(tlsCertificateState.provisionedClientCertificates).toEqual([]);

    const tlsClientState = server.stateOf(MatterbridgeTlsClientManagementServer);
    expect(tlsClientState.maxProvisioned).toBe(5);
    expect(tlsClientState.provisionedEndpoints).toEqual([]);
  });
});
