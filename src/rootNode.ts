/**
 * @file src/rootNode.ts
 * @description This file contains the addRootNodeCamera() helper that configures the Root Node of a Camera device's own Matter server node.
 * @author Luca Liguori
 * @contributor Ludovic BOUÉ
 * @created 2026-07-14
 * @version 1.0.0
 * @license Apache-2.0
 *
 * Copyright 2026, 2027, 2028 Luca Liguori.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

// Matterbridge
import type { MatterbridgeEndpoint } from 'matterbridge';
import { MATTER_EPOCH_US, MatterbridgeTimeSynchronizationServer, MatterbridgeTlsCertificateManagementServer, MatterbridgeTlsClientManagementServer } from 'matterbridge/behaviors';
import { DescriptorServer, PowerSourceServer } from 'matterbridge/matter/behaviors';
import { PowerSource, TimeSynchronization } from 'matterbridge/matter/clusters';
import { EndpointNumber } from 'matterbridge/matter/types';

/**
 * Wired Power Source server for a Root Node that is already installed (added with `behaviors.require()` after the
 * server node is created).
 *
 * Requiring a behavior on an installed endpoint fires `ServersChanged`, so the Descriptor reactor opens its own
 * transaction and locks `descriptor.state` to rewrite the serverList. The late activation of `PowerSourceServer`
 * then calls `DescriptorServer.addDeviceTypes('PowerSource')` in `initialize()`, which locks `descriptor.state`
 * synchronously and fails with `synchronous-transaction-conflict`.
 *
 * This server first adds the Descriptor and itself to the late activation transaction and awaits `begin()`, so the
 * locks are acquired asynchronously after the Descriptor reactor commits. The Power Source device type and the
 * Power Source cluster are then written in the same transaction.
 */
export class RootPowerSourceServer extends PowerSourceServer.with(PowerSource.Feature.Wired) {
  override async initialize(): Promise<void> {
    const descriptor = await this.agent.load(DescriptorServer);
    await this.context.transaction.addResources(descriptor, this);
    await this.context.transaction.begin();
    await super.initialize();
  }
}

/**
 * Configures the Root Node (endpoint 0) of a `mode: 'server'` Camera device's own Matter server node with the
 * clusters required by the Camera device type's Root Node Condition Requirements
 * (Matter 1.6.1 Device Library § 16.1.5): `TLSCertificatesCond`, `PowerSourceCond`,
 * `TimeSyncWithNTPCCond`, `TimeSyncWithClientCond`, `TimeSyncWithTZCond` and `TLSClientCond`.
 *
 * Per the Root Node device type, Cluster and Element Requirements
 * (Matter 1.6.1 Device Library § 2.1.4, § 2.1.5, § 2.1.6), these six conditions resolve to:
 * - Power Source (0x0011) composed onto the Root Node itself (`PowerSourceCond`).
 * - Time Synchronization (0x0038) server with the TimeSyncClient, NtpClient and TimeZone features enabled
 *   (`TimeSyncWithClientCond`, `TimeSyncWithNTPCCond`, `TimeSyncWithTZCond`).
 * - TLS Certificate Management (0x0801) server (`TLSCertificatesCond`).
 * - TLS Client Management (0x0802) server (`TLSClientCond`).
 *
 * This only applies to a Camera running as its own independent server node: a bridged Camera's Root Node is
 * Matterbridge's shared aggregator node, which a plugin does not own and must not modify.
 *
 * @param {MatterbridgeEndpoint} device - A Camera device registered with `mode: 'server'`. Must be called after
 * `await this.registerDevice(device)` has resolved, since `device.serverNode` (the independent Matter server node
 * hosting the device's own Root Node) is only created as part of device registration.
 * @returns {Promise<MatterbridgeEndpoint>} The same device, for chaining.
 * @throws {Error} If `device.serverNode` is not set, i.e. the device was not registered with `mode: 'server'`.
 *
 * @remarks
 * Also ensures `TimeSynchronization.id` is listed in the Root Node's Descriptor `clientList` (for
 * `TimeSyncWithClientCond`, matching Matterbridge's `rootCameraEndpoint()`).
 *
 * `device.serverNode` is not a documented plugin API: Matterbridge does not currently expose a supported way for
 * plugin code to configure a `mode: 'server'` device's Root Node, so this helper reaches into the underlying
 * matter.js `ServerNode` directly. It may need to be revisited if Matterbridge core adds first-class support for this.
 */
export async function addRootNodeCamera(device: MatterbridgeEndpoint): Promise<MatterbridgeEndpoint> {
  if (!device.serverNode) {
    throw new Error(`addRootNodeCamera requires device.serverNode to be set: register the device with mode: 'server' before calling this helper.`);
  }
  const root = device.serverNode;

  // Matter 1.6.1 Device Library § 16.1.5, § 2.1.4: PowerSourceCond is mandatory for a Camera, so the Power Source device type is on the Root Node.
  // Matterbridge already adds a Wired Power Source to the Root Node with --root-camera or MATTERBRIDGE_CHIP_TEST: keep it.
  if (!root.behaviors.supported.powerSource) {
    root.behaviors.require(RootPowerSourceServer, {
      status: PowerSource.PowerSourceStatus.Active,
      order: 0,
      description: 'AC Power',
      endpointList: [EndpointNumber(0)],
      wiredCurrentType: PowerSource.WiredCurrentType.Ac,
    });
  }
  // RootPowerSourceServer.initialize() adds the Power Source (0x0011) device type to the Root Node's Descriptor
  // deviceTypeList, alongside the Root Node (0x0016) entry matter.js already sets, in the same transaction.

  // Matter 1.6.1 Device Library § 16.1.5, § 2.1.5, § 2.1.6: TimeSyncWithClientCond, TimeSyncWithNTPCCond and TimeSyncWithTZCond are mandatory for a Camera, so the
  // Root Node has Time Synchronization with the TimeSyncClient, NTPClient and TimeZone features, backed by the host clock.
  if (!root.behaviors.supported.timeSynchronization) {
    root.behaviors.require(MatterbridgeTimeSynchronizationServer, {
      utcTime: null,
      granularity: TimeSynchronization.Granularity.NoTimeGranularity,
      timeSource: TimeSynchronization.TimeSource.None,
      trustedTimeSource: null,
      defaultNtp: null,
      supportsDnsResolve: false,
      // The epoch-us ValidAt 0 of the first entry is the Matter epoch, kept by matter.js as Unix microseconds.
      timeZone: [{ offset: 0, validAt: MATTER_EPOCH_US }],
      dstOffset: [],
      localTime: null,
      timeZoneDatabase: TimeSynchronization.TimeZoneDatabase.None,
      // Matter 1.6.1 Core § 11.17.8.11: TimeZoneListMaxSize is 1 or 2, the second entry handling a scheduled time zone change.
      timeZoneListMaxSize: 2,
      dstOffsetListMaxSize: 2,
    });
  }

  // Matter 1.6.1 Device Library § 16.1.5, § 2.1.5: TLSCertificatesCond is mandatory for a Camera, so the Root Node has the TLS Certificate Management server.
  if (!root.behaviors.supported.tlsCertificateManagement) {
    root.behaviors.require(MatterbridgeTlsCertificateManagementServer, {
      maxRootCertificates: 5,
      provisionedRootCertificates: [],
      maxClientCertificates: 5,
      provisionedClientCertificates: [],
    });
  }

  // Matter 1.6.1 Device Library § 16.1.5, § 2.1.5: TLSClientCond is mandatory for a Camera, so the Root Node has the TLS Client Management server.
  if (!root.behaviors.supported.tlsClientManagement) {
    root.behaviors.require(MatterbridgeTlsClientManagementServer, {
      maxProvisioned: 5,
      provisionedEndpoints: [],
    });
  }
  // Matter 1.6.1 Device Library § 16.1.5, § 2.1.5: TimeSyncWithClientCond also requires the Time Synchronization client cluster on the Root Node.
  const currentClientList = root.stateOf(DescriptorServer).clientList;
  if (!currentClientList.includes(TimeSynchronization.id)) {
    await root.setStateOf(DescriptorServer, { clientList: [...currentClientList, TimeSynchronization.id] });
  }
  // root.lifecycle.online.on(() => Logger.get('Root Server Node').info(root));
  return device;
}
