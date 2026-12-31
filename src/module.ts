/**
 * @file src/module.ts
 * @description This file contains the class ExampleMatterbridgeCameraPlatform.
 * @author Luca Liguori
 * @contributor Ludovic BOUÉ
 * @created 2026-01-27
 * @version 1.1.0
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

import { inspect } from 'node:util';

import { getSemtag, MatterbridgeDynamicPlatform } from 'matterbridge';
import type { MatterbridgeEndpoint, PlatformConfig, PlatformMatterbridge } from 'matterbridge';
import { hasFfmpeg, installFfmpeg, MatterbridgeBindingServer } from 'matterbridge/behaviors';
import {
  AudioDoorbell,
  Camera,
  CameraController,
  type CameraOptions,
  Chime,
  closeWebRtcSessions,
  Doorbell,
  FloodlightCamera,
  Intercom,
  SnapshotCamera,
  VideoDoorbell,
} from 'matterbridge/devices/camera';
import { RESET, type AnsiLogger } from 'matterbridge/logger';
import { CommonNumberTag, UINT16_MAX, UINT32_MAX } from 'matterbridge/matter';
import { ChimeClient } from 'matterbridge/matter/behaviors';
import { Identify, Chime as ChimeCluster, PowerSource } from 'matterbridge/matter/clusters';
import { isDocker, isValidNumber, parseVersionString } from 'matterbridge/utils';

import { addRootNodeCamera } from './rootNode.js';

export type CameraPlatformConfig = PlatformConfig & {
  whiteList: string[];
  blackList: string[];
  autoInstallFfmpeg: boolean;
  videoGenerator: 'none' | 'test' | 'webcam' | 'rtsp';
  videoSource?: string;
  videoResolution: 'auto' | '1920x1080' | '1280x720' | '640x360' | '1280x960' | '640x480' | '320x240';
  videoBitrate: number;
  audioGenerator: 'none' | 'test' | 'microphone' | 'rtsp';
  audioSource?: string;
  privacy: boolean;
  watermark: boolean;
  osd: boolean;
  nightVision?: boolean;
  storage?: boolean;
  imageControl?: boolean;
  hardPrivacyModeOn: boolean;
  animationInterval: number;
};

/**
 * This is the standard interface for Matterbridge plugins.
 * Each plugin should export a default function that follows this signature.
 *
 * @param {PlatformMatterbridge} matterbridge - An instance of MatterBridge. This is the main interface for interacting with the MatterBridge system.
 * @param {AnsiLogger} log - An instance of AnsiLogger. This is used for logging messages in a format that can be displayed with ANSI color codes.
 * @param {PlatformConfig} config - The platform configuration.
 * @returns {ExampleMatterbridgeCameraPlatform} - An instance of the ExampleMatterbridgeCameraPlatform. This is the main interface for interacting with the camera example plugin.
 */
export default function initializePlugin(matterbridge: PlatformMatterbridge, log: AnsiLogger, config: CameraPlatformConfig): ExampleMatterbridgeCameraPlatform {
  return new ExampleMatterbridgeCameraPlatform(matterbridge, log, config);
}

/** The WebRTC media options of the camera devices, as accepted by `CameraOptions.weriftOfferOptions`. */
export type WeriftOfferOptions = NonNullable<CameraOptions['weriftOfferOptions']>;

export class ExampleMatterbridgeCameraPlatform extends MatterbridgeDynamicPlatform {
  animationPhase: number = 0;
  animationInterval: NodeJS.Timeout | undefined;
  /** The WebRTC media options built from the config and shared by every device with a WebRtcTransportProvider cluster. */
  readonly weriftOfferOptions: WeriftOfferOptions;

  constructor(
    matterbridge: PlatformMatterbridge,
    log: AnsiLogger,
    override config: CameraPlatformConfig,
  ) {
    super(matterbridge, log, config);

    // Verify that Matterbridge is the correct version
    if (typeof this.verifyMatterbridgeVersion !== 'function' || !this.verifyMatterbridgeVersion('3.11.10')) {
      throw new Error(`This plugin requires Matterbridge version >= "3.11.10". Please update Matterbridge to the latest version in the frontend.`);
    }

    this.log.info(`Initializing platform ${this.config.name}...`);

    // Normalize old config values to new ones
    this.config.whiteList ??= [];
    this.config.blackList ??= [];
    this.config.autoInstallFfmpeg ??= true;
    this.config.videoGenerator ??= 'test';
    this.config.videoResolution ??= 'auto';
    this.config.videoBitrate ??= 1000;
    this.config.audioGenerator ??= 'test';
    this.config.privacy ??= true;
    this.config.watermark ??= true;
    this.config.osd ??= true;
    this.config.nightVision ??= true;
    this.config.storage ??= true;
    this.config.imageControl ??= true;
    this.config.hardPrivacyModeOn ??= false;
    this.config.animationInterval ??= 60;
    this.config.debug ??= false;
    this.config.unregisterOnShutdown ??= false;
    // The media sources of the devices with a WebRtcTransportProvider cluster
    this.weriftOfferOptions = {
      offerVideo: true,
      offerAudio: true,
      videoSource: this.config.videoGenerator,
      videoSourceDevice: this.config.videoSource,
      // auto is passed as unset, so each session follows the resolution of its allocated video stream
      videoResolution: this.config.videoResolution === 'auto' ? undefined : this.config.videoResolution,
      videoBitrate: this.config.videoBitrate,
      audioSource: this.config.audioGenerator,
      audioSourceDevice: this.config.audioSource,
    };

    this.log.debug(`Platform ${this.config.name} config:\n${RESET}${inspect(this.config, { depth: 10, colors: true })}`);
    this.log.debug(`Platform ${this.config.name} WebRTC options:\n${RESET}${inspect(this.weriftOfferOptions, { depth: 10, colors: true })}`);

    this.log.info(`Platform ${this.config.name} initialized successfully`);
  }

  override async onStart(reason?: string): Promise<void> {
    this.log.info(`Starting platform ${this.config.name} with reason: ${reason ?? 'no reason provided'}...`);

    // Docker or another container (e.g. a dev container) only: install ffmpeg when it is missing
    if ((this.matterbridge.restartMode === 'docker' || isDocker()) && this.config.autoInstallFfmpeg && !hasFfmpeg()) {
      this.log.info('Installing ffmpeg...');
      this.wssSendSnackbarMessage('Installing ffmpeg...', 10, 'info');
      if (await installFfmpeg()) {
        const message = 'ffmpeg installed successfully';
        this.log.info(message);
        this.wssSendSnackbarMessage(message, 10, 'success');
      } else {
        const message = 'Failed to install ffmpeg: install it manually in the container';
        this.log.error(message);
        this.wssSendSnackbarMessage(message, 0, 'error');
      }
    }

    // Wait for the platform to fully load the select if you use them.
    await this.ready;

    // Clear the select since we add all the devices.
    await this.clearSelect();

    const exampleChime = new Chime('Chime', 'CHIME-001', {
      identifyType: Identify.IdentifyType.AudibleBeep,
      powerSourceType: 'Replaceable',
      installedChimeSounds: [
        { chimeId: 0, name: 'Default Chime' },
        { chimeId: 1, name: 'Chime 1' },
        { chimeId: 2, name: 'Chime 2' },
      ],
      selectedChime: 0,
      enabled: true,
    });
    await this.addDevice(exampleChime);

    const exampleDoorbell = new Doorbell('Doorbell', 'DOORBELL-001', {
      identifyType: Identify.IdentifyType.VisibleIndicator,
      powerSourceType: 'Rechargeable',
    });
    await this.addDevice(exampleDoorbell);

    const exampleAudioDoorbell = new AudioDoorbell('Audio Doorbell', 'AUDIODOORBELL-001', {
      identifyType: Identify.IdentifyType.VisibleIndicator,
      powerSourceType: 'Replaceable',
      weriftOfferOptions: { ...this.weriftOfferOptions, offerVideo: false, videoSource: 'none' },
    });
    await this.addDevice(exampleAudioDoorbell);

    // A Snapshot Camera has no WebRTC video stream: it captures its snapshots directly from the configured video source
    const exampleSnapshotCamera = new SnapshotCamera('Snapshot Camera', 'SNAPSHOTCAMERA-001', {
      identifyType: Identify.IdentifyType.VisibleIndicator,
      powerSourceType: 'Wired',
      snapshotSource: this.config.videoGenerator === 'none' ? undefined : this.config.videoGenerator,
      snapshotSourceDevice: this.config.videoSource,
    });
    await this.addDevice(exampleSnapshotCamera);

    const exampleCamera = new Camera('Camera', 'CAMERA-001', {
      privacy: this.config.privacy,
      watermark: this.config.watermark,
      osd: this.config.osd,
      nightVision: this.config.nightVision,
      storage: this.config.storage,
      imageControl: this.config.imageControl,
      hardPrivacyModeOn: this.config.hardPrivacyModeOn,
      weriftOfferOptions: { ...this.weriftOfferOptions },
    });
    await this.addDevice(exampleCamera);

    const examplePtzCamera = new Camera('PTZ Camera', 'PTZCAMERA-001', {
      identifyType: Identify.IdentifyType.VisibleIndicator,
      powerSourceType: 'Wired',
      ptz: true,
      privacy: this.config.privacy,
      watermark: this.config.watermark,
      osd: this.config.osd,
      nightVision: this.config.nightVision,
      storage: this.config.storage,
      imageControl: this.config.imageControl,
      hardPrivacyModeOn: this.config.hardPrivacyModeOn,
      weriftOfferOptions: { ...this.weriftOfferOptions },
    });
    await this.addDevice(examplePtzCamera);

    const exampleFloodlightCamera = new FloodlightCamera('Floodlight Camera', 'FLOODLIGHTCAMERA-001', {
      powerSourceType: 'Battery',
      cameraOptions: {
        identifyType: Identify.IdentifyType.VisibleIndicator,
        privacy: this.config.privacy,
        watermark: this.config.watermark,
        osd: this.config.osd,
        nightVision: this.config.nightVision,
        storage: this.config.storage,
        imageControl: this.config.imageControl,
        hardPrivacyModeOn: this.config.hardPrivacyModeOn,
        weriftOfferOptions: { ...this.weriftOfferOptions },
      },
      lightOptions: { name: 'Floodlight' },
    });
    await this.addDevice(exampleFloodlightCamera);

    const exampleIntercom = new Intercom('Intercom', 'INTERCOM-001', {
      identifyType: Identify.IdentifyType.VisibleIndicator,
      powerSourceType: 'Replaceable',
      weriftOfferOptions: { ...this.weriftOfferOptions, offerVideo: false, videoSource: 'none' },
    });
    await this.addDevice(exampleIntercom);

    const exampleVideoDoorbell = new VideoDoorbell('Video Doorbell', 'VIDEODOORBELL-001', {
      powerSourceType: 'Wired',
      cameraOptions: {
        identifyType: Identify.IdentifyType.VisibleIndicator,
        privacy: this.config.privacy,
        watermark: this.config.watermark,
        osd: this.config.osd,
        nightVision: this.config.nightVision,
        storage: this.config.storage,
        imageControl: this.config.imageControl,
        hardPrivacyModeOn: this.config.hardPrivacyModeOn,
        weriftOfferOptions: { ...this.weriftOfferOptions },
      },
    });
    await this.addDevice(exampleVideoDoorbell);

    const exampleCameraController = new CameraController('Camera Controller', 'CAMERACONTROLLER-001', {
      powerSourceType: 'Wired',
    });
    await this.addDevice(exampleCameraController);

    // We add below the server chime and doorbell as separate Matter nodes (mode: 'server'), rather than as bridged endpoints, so that they can be bound to each other to test Doorbell (see the README's Doorbell pairing section).
    // Each server-mode device has a Common Number tag, so it stays distinct from a sibling of the same device type when the test environment adds it under the aggregator.

    const serverChime = new Chime('Server Chime', 'SERVER-CHIME-001', {
      identifyType: Identify.IdentifyType.AudibleBeep,
      powerSourceType: 'Battery',
      installedChimeSounds: [
        { chimeId: 0, name: 'Default' },
        { chimeId: 1, name: 'Phone Ring' },
        { chimeId: 2, name: 'Doorbell Ring' },
      ],
      selectedChime: 0,
      enabled: true,
      tagList: [getSemtag(CommonNumberTag.One, 'Server Chime')],
      mode: 'server',
    });
    await this.addDevice(serverChime);
    serverChime.subscribeAttribute(ChimeCluster, 'enabled', (newValue, oldValue) => {
      this.log.info(`Server Chime enabled attribute changed from ${oldValue} to ${newValue}`);
    });
    // A separate Matter node (mode: 'server') owns its Root Node, so it can carry the Root Node clusters a Camera requires
    // (Power Source, Time Synchronization, TLS Certificate Management and TLS Client Management), which a bridged Camera cannot.
    if (serverChime.serverNode) await addRootNodeCamera(serverChime);

    const serverDoorbell = new Doorbell('Server Doorbell', 'SERVER-DOORBELL-001', {
      tagList: [getSemtag(CommonNumberTag.One, 'Server Doorbell')],
      mode: 'server',
    });
    await this.addDevice(serverDoorbell);
    // A separate Matter node (mode: 'server') owns its Root Node, so it can carry the Root Node clusters a Camera requires
    // (Power Source, Time Synchronization, TLS Certificate Management and TLS Client Management), which a bridged Camera cannot.
    if (serverDoorbell.serverNode) await addRootNodeCamera(serverDoorbell);

    // 2 separate Matter node (mode: 'server'), rather than a second bridged endpoint, so Intercom 1 and Intercom 2 can
    // be bound to each other to test two-way calling (see the README's Intercom pairing section).

    const serverIntercom1 = new Intercom('Server Intercom 1', 'SERVER-INTERCOM1-001', {
      tagList: [getSemtag(CommonNumberTag.One, 'Server Intercom 1')],
      mode: 'server',
      weriftOfferOptions: { ...this.weriftOfferOptions, offerVideo: false, videoSource: 'none' },
    });
    await this.addDevice(serverIntercom1);
    // A separate Matter node (mode: 'server') owns its Root Node, so it can carry the Root Node clusters a Camera requires
    // (Power Source, Time Synchronization, TLS Certificate Management and TLS Client Management), which a bridged Camera cannot.
    if (serverIntercom1.serverNode) await addRootNodeCamera(serverIntercom1);

    const serverIntercom2 = new Intercom('Server Intercom 2', 'SERVER-INTERCOM2-001', {
      tagList: [getSemtag(CommonNumberTag.Two, 'Server Intercom 2')],
      mode: 'server',
      weriftOfferOptions: { ...this.weriftOfferOptions, offerVideo: false, videoSource: 'none' },
    });
    await this.addDevice(serverIntercom2);
    // A separate Matter node (mode: 'server') owns its Root Node, so it can carry the Root Node clusters a Camera requires
    // (Power Source, Time Synchronization, TLS Certificate Management and TLS Client Management), which a bridged Camera cannot.
    if (serverIntercom2.serverNode) await addRootNodeCamera(serverIntercom2);

    const serverCamera = new Camera('Server Camera', 'SERVER-CAMERA-001', {
      identifyType: Identify.IdentifyType.VisibleIndicator,
      privacy: this.config.privacy,
      watermark: this.config.watermark,
      osd: this.config.osd,
      nightVision: this.config.nightVision,
      storage: this.config.storage,
      imageControl: this.config.imageControl,
      hardPrivacyModeOn: this.config.hardPrivacyModeOn,
      tagList: [getSemtag(CommonNumberTag.One, 'Server Camera')],
      mode: 'server',
      weriftOfferOptions: { ...this.weriftOfferOptions },
    });
    await this.addDevice(serverCamera);
    // A separate Matter node (mode: 'server') owns its Root Node, so it can carry the Root Node clusters a Camera requires
    // (Power Source, Time Synchronization, TLS Certificate Management and TLS Client Management), which a bridged Camera cannot.
    if (serverCamera.serverNode) await addRootNodeCamera(serverCamera);

    this.log.info(`Platform ${this.config.name} started successfully`);
  }

  override async onConfigure(): Promise<void> {
    await super.onConfigure();
    this.log.info(`Configuring platform ${this.config.name}...`);

    const exampleChime: Chime | undefined = this.getDeviceById('Chime-CHIME-001');
    await exampleChime?.setCluster(
      PowerSource,
      { batChargeLevel: PowerSource.BatChargeLevel.Ok, batPercentRemaining: 150, batQuantity: 2, batReplacementDescription: 'AA' },
      exampleChime.log,
    );
    await exampleChime?.setCluster(ChimeCluster, { enabled: true, selectedChime: 0 }, exampleChime.log);

    const serverChime: Chime | undefined = this.getDeviceById('ServerChime-SERVER-CHIME-001');
    await serverChime?.setCluster(
      PowerSource,
      { batChargeLevel: PowerSource.BatChargeLevel.Ok, batPercentRemaining: 150, batVoltage: 2900, batReplacementNeeded: false },
      serverChime.log,
    );
    await serverChime?.setCluster(ChimeCluster, { enabled: true, selectedChime: 0 }, serverChime.log);

    if (this.config.animationInterval > 0) {
      clearInterval(this.animationInterval);
      this.animationInterval = setInterval(() => void this.animationHandler(), this.config.animationInterval * 1000);
    }

    this.log.info(`Platform ${this.config.name} configured successfully`);
  }

  /**
   * Adds a device to the platform.
   *
   * @param {MatterbridgeEndpoint} device - The device to add.
   * @returns {Promise<void>} - A promise that resolves when the device has been added.
   */
  async addDevice(device: MatterbridgeEndpoint): Promise<void> {
    // v8 ignore else -- is just a type guard to ensure that the device has a serialNumber and deviceName before proceeding.
    if (device.serialNumber && device.deviceName) {
      device.softwareVersion = parseVersionString(this.version);
      device.softwareVersionString = this.version === '' ? 'Unknown' : this.version;
      device.hardwareVersion = parseVersionString(this.matterbridge.matterbridgeVersion);
      device.hardwareVersionString = this.matterbridge.matterbridgeVersion;
      device.softwareVersion = isValidNumber(device.softwareVersion, 0, UINT32_MAX) ? device.softwareVersion : undefined;
      device.softwareVersionString = device.softwareVersionString.slice(0, 64);
      device.hardwareVersion = isValidNumber(device.hardwareVersion, 0, UINT16_MAX) ? device.hardwareVersion : undefined;
      device.hardwareVersionString = device.hardwareVersionString.slice(0, 64);
      this.setSelectDevice(device.serialNumber, device.deviceName);
      if (this.validateDevice([device.deviceName, device.serialNumber])) await this.registerDevice(device);
    }
  }

  /** Handles the animation logic for the platform.
   * This method is called at regular intervals defined by the animationInterval configuration.
   *
   * @returns {Promise<void>} A promise that resolves when the animation handling is complete.
   */
  async animationHandler(): Promise<void> {
    this.animationPhase = this.animationPhase + 1;
    this.animationPhase = this.animationPhase > 10 ? 0 : this.animationPhase;
    this.log.info(`Platform ${this.config.name} animation phase: ${this.animationPhase}`);

    const serverDoorbell: Doorbell | undefined = this.getDeviceById('ServerDoorbell-SERVER-DOORBELL-001');
    const serverChime: Chime | undefined = this.getDeviceById('ServerChime-SERVER-CHIME-001');
    // v8 ignore else -- is just a type guard to ensure that the serverDoorbell and serverChime are defined before proceeding.
    if (serverDoorbell && serverChime) {
      switch (this.animationPhase) {
        case 1:
        case 6:
          this.log.info(`Platform ${this.config.name} disabling server doorbell chime...`);
          await serverDoorbell.act(async (agent) => {
            const chimeEndpoint = agent.get(MatterbridgeBindingServer).getEndpoint(ChimeCluster.id);
            await chimeEndpoint?.setStateOf(ChimeClient, { enabled: false });
          });
          break;
        case 2:
        case 7:
          this.log.info(`Platform ${this.config.name} enabling server doorbell chime...`);
          await serverDoorbell.act(async (agent) => {
            const chimeEndpoint = agent.get(MatterbridgeBindingServer).getEndpoint(ChimeCluster.id);
            await chimeEndpoint?.setStateOf(ChimeClient, { enabled: true });
          });
          break;
        case 3:
        case 8:
          this.log.info(`Platform ${this.config.name} playing server doorbell chime sound 0...`);
          await serverDoorbell.act(async (agent) => {
            const chimeEndpoint = agent.get(MatterbridgeBindingServer).getEndpoint(ChimeCluster.id);
            await chimeEndpoint?.commandsOf(ChimeClient).playChimeSound({ chimeId: 0 });
          });
          break;
        case 4:
        case 9:
          this.log.info(`Platform ${this.config.name} playing server doorbell chime sound 1...`);
          await serverDoorbell.act(async (agent) => {
            const chimeEndpoint = agent.get(MatterbridgeBindingServer).getEndpoint(ChimeCluster.id);
            await chimeEndpoint?.commandsOf(ChimeClient).playChimeSound({ chimeId: 1 });
          });
          break;
        case 5:
        case 10:
          this.log.info(`Platform ${this.config.name} playing server doorbell chime sound 2...`);
          await serverDoorbell.act(async (agent) => {
            const chimeEndpoint = agent.get(MatterbridgeBindingServer).getEndpoint(ChimeCluster.id);
            await chimeEndpoint?.commandsOf(ChimeClient).playChimeSound({ chimeId: 2 });
          });
          break;
        // No default
      }
    }
  }

  /**
   * Called when an action button defined in the plugin schema is pressed.
   *
   * @param {string} action - The action triggered by the button in the plugin config.
   * @param {string} [value] - The value of the field of the action button.
   * @param {string} [id] - The id of the schema associated with the action.
   */
  override async onAction(action: string, value?: string, id?: string): Promise<void> {
    this.log.info(`Received action ${action}${value ? ' with ' + value : ''}${id ? ' for schema ' + id : ''}`);
    if (action === 'installFfmpeg') {
      if (hasFfmpeg()) {
        this.wssSendSnackbarMessage('ffmpeg is already installed', 10, 'info');
        return;
      }
      this.log.info('Installing ffmpeg...');
      this.wssSendSnackbarMessage('Installing ffmpeg...', 10, 'info');
      if (await installFfmpeg()) {
        const message = 'ffmpeg installed successfully';
        this.log.info(message);
        this.wssSendSnackbarMessage(message, 10, 'success');
      } else {
        const message = 'Failed to install ffmpeg: requires Linux, root privileges or passwordless sudo, and apk or apt-get. See the logs for details.';
        this.log.error(message);
        this.wssSendSnackbarMessage(message, 0, 'error');
      }
    }
  }

  override async onShutdown(reason?: string): Promise<void> {
    // Close the WebRTC sessions before super.onShutdown(), which clears the registered devices
    for (const device of this.getDevices()) await closeWebRtcSessions(device);
    await super.onShutdown(reason);
    this.log.info(`Shutting down platform ${this.config.name} with reason: ${reason ?? 'no reason provided'}...`);

    clearInterval(this.animationInterval);
    this.animationInterval = undefined;

    if (this.config.unregisterOnShutdown) await this.unregisterAllDevices();

    this.log.info(`Platform ${this.config.name} shut down successfully`);
  }
}
