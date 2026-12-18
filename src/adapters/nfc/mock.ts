// The mock reader for `MOCK_HARDWARE=true` and the tests: it looks like the ACR1552U-M1 – two readers, the
// contactless one and a SAM slot – and holds at most one emulated tag (./emulated-tag.ts). A test or a developer
// plugs the reader in or pulls it and places or removes a tag; the NFC service sees the same events as from PC/SC
// and talks to the tag with the same commands.

import { cardOf, type EmulatedTag } from './emulated-tag.ts';
import type { NfcHardware, NfcHardwareEvent, NfcHardwareStart } from './hardware.ts';

/** Named like the real slots, so that the reader choice by name is exercised; no serial number. */
export const MOCK_READERS = {
  contactless: 'Mock ACR1552 1S CL Reader [Mock ACR1552 1S CL Reader PICC] 00 00',
  sam: 'Mock ACR1552 1S CL Reader [Mock ACR1552 1S CL Reader SAM] 01 00',
} as const;

export interface MockNfcControls {
  /** Plugs the reader in (both slots). */
  connectReader(): void;
  /** Pulls the reader: a tag on it is gone for the service, and comes back with the reader. */
  disconnectReader(): void;
  /** Puts a tag on the reader, taking off the one that lay there. */
  placeTag(tag: EmulatedTag): void;
  /** Takes the tag off. */
  removeTag(): void;
  readonly tag: EmulatedTag | null;
  readonly connected: boolean;
}

export function createMockNfcHardware(options: { connected?: boolean } = {}): {
  hardware: NfcHardware;
  controls: MockNfcControls;
} {
  let connected = options.connected ?? true;
  let tag: EmulatedTag | null = null;
  let started: NfcHardwareStart | null = null;
  /** Whether the service was told about the tag on the contactless slot. */
  let inserted = false;

  const emit = (event: NfcHardwareEvent) => started?.onEvent(event);
  const watched = (reader: string) => started?.watch(reader) ?? false;

  function insert() {
    if (!started || !connected || !tag || inserted || !watched(MOCK_READERS.contactless)) return;
    inserted = true;
    emit({ type: 'card_inserted', reader: MOCK_READERS.contactless, card: cardOf(tag) });
  }

  function takeOff() {
    if (!inserted) return;
    inserted = false;
    emit({ type: 'card_removed', reader: MOCK_READERS.contactless });
  }

  function attach() {
    for (const reader of [MOCK_READERS.contactless, MOCK_READERS.sam]) {
      if (watched(reader)) emit({ type: 'reader_attached', reader });
    }
    insert();
  }

  const hardware: NfcHardware = {
    kind: 'mock',
    start(start) {
      started = start;
      emit({ type: 'available' });
      if (connected) attach();
    },
    async stop() {
      started = null;
      inserted = false;
    },
  };

  const controls: MockNfcControls = {
    connectReader() {
      if (connected) return;
      connected = true;
      if (started) attach();
    },
    disconnectReader() {
      if (!connected) return;
      takeOff();
      connected = false;
      for (const reader of [MOCK_READERS.contactless, MOCK_READERS.sam]) {
        if (watched(reader)) emit({ type: 'reader_detached', reader });
      }
    },
    placeTag(next) {
      if (tag) controls.removeTag();
      tag = next;
      insert();
    },
    removeTag() {
      tag?.remove();
      tag = null;
      takeOff();
    },
    get tag() {
      return tag;
    },
    get connected() {
      return connected;
    },
  };

  return { hardware, controls };
}
