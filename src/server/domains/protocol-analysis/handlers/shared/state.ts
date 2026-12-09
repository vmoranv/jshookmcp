import type { ServerEventMap } from '@server/EventBus';

export type ProtocolAtomicEvent =
  | 'protocol:pattern_detected'
  | 'protocol:payload_built'
  | 'protocol:payload_mutated'
  | 'protocol:ethernet_frame_built'
  | 'protocol:arp_built'
  | 'protocol:ip_packet_built'
  | 'protocol:icmp_echo_built'
  | 'protocol:checksum_applied'
  | 'protocol:pcap_written'
  | 'protocol:pcap_read'
  | 'protocol:pcapng_written'
  | 'protocol:pcapng_read'
  | 'protocol:dns_dissected'
  | 'protocol:http_dissected';

export type ProtocolAtomicEventPayload<K extends ProtocolAtomicEvent> = Omit<
  ServerEventMap[K],
  'timestamp'
>;
