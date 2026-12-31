use std::error::Error;
use std::fs;
use std::io::Read;
use std::net::{IpAddr, Ipv4Addr};
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::mpsc;
use tokio::time::{sleep, timeout};
use webrtc::api::interceptor_registry::register_default_interceptors;
use webrtc::api::media_engine::{MediaEngine, MIME_TYPE_H264};
use webrtc::api::setting_engine::SettingEngine;
use webrtc::api::{APIBuilder, API};
use webrtc::ice::candidate::candidate_base::unmarshal_candidate;
use webrtc::ice::candidate::{Candidate, CandidateType};
use webrtc::ice::mdns::MulticastDnsMode;
use webrtc::ice::network_type::NetworkType;
use webrtc::ice_transport::ice_candidate_type::RTCIceCandidateType;
use webrtc::ice_transport::ice_protocol::RTCIceProtocol;
use webrtc::interceptor::registry::Registry;
use webrtc::media::Sample;
use webrtc::peer_connection::configuration::RTCConfiguration;
use webrtc::peer_connection::peer_connection_state::RTCPeerConnectionState;
use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;
use webrtc::peer_connection::RTCPeerConnection;
use webrtc::rtp::codecs::h264::H264Packet;
use webrtc::rtp::packetizer::Depacketizer;
use webrtc::rtp_transceiver::rtp_codec::{
    RTCRtpCodecCapability, RTCRtpCodecParameters, RTPCodecType,
};
use webrtc::rtp_transceiver::rtp_transceiver_direction::RTCRtpTransceiverDirection;
use webrtc::rtp_transceiver::RTCRtpTransceiverInit;
use webrtc::track::track_local::track_local_static_sample::TrackLocalStaticSample;
use webrtc::track::track_remote::TrackRemote;

type ProbeResult<T> = Result<T, Box<dyn Error + Send + Sync>>;

const LOOPBACK: IpAddr = IpAddr::V4(Ipv4Addr::LOCALHOST);
const CLOCK_RATE: u32 = 90_000;
const PAYLOAD_TYPE: u8 = 102;
const DEADLINE: Duration = Duration::from_secs(12);
const MAX_ANNEX_B_INPUT_BYTES: usize = 16 * 1024 * 1024;
const MAX_RTP_PACKETS_PER_ACCESS_UNIT: usize = 17_000;
const RTP_OUTBOUND_MTU: usize = 1_200;
const RTP_HEADER_BYTES: usize = 12;
const H264_FU_HEADER_BYTES: usize = 2;
const RTP_PACKETIZATION_MARGIN_BYTES: usize = 200;
const MIN_H264_BYTES_PER_RTP_PACKET: usize = RTP_OUTBOUND_MTU - RTP_PACKETIZATION_MARGIN_BYTES;

fn require(condition: bool, failure: &'static str) -> ProbeResult<()> {
    if condition {
        Ok(())
    } else {
        Err(failure.into())
    }
}

fn h264() -> RTCRtpCodecCapability {
    RTCRtpCodecCapability {
        mime_type: MIME_TYPE_H264.into(),
        clock_rate: CLOCK_RATE,
        sdp_fmtp_line: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f"
            .into(),
        ..Default::default()
    }
}

fn loopback_api() -> ProbeResult<API> {
    let mut media = MediaEngine::default();
    media.register_codec(
        RTCRtpCodecParameters {
            capability: h264(),
            payload_type: PAYLOAD_TYPE,
            ..Default::default()
        },
        RTPCodecType::Video,
    )?;
    let interceptors = register_default_interceptors(Registry::new(), &mut media)?;

    let mut settings = SettingEngine::default();
    settings.set_network_types(vec![NetworkType::Udp4]);
    settings.set_include_loopback_candidate(true);
    settings.set_ip_filter(Box::new(|ip| ip == LOOPBACK));
    settings.set_ice_multicast_dns_mode(MulticastDnsMode::Disabled);
    Ok(APIBuilder::new()
        .with_media_engine(media)
        .with_interceptor_registry(interceptors)
        .with_setting_engine(settings)
        .build())
}

fn verify_loopback_sdp(description: &RTCSessionDescription) -> ProbeResult<()> {
    let sdp = description.unmarshal()?;
    let mut candidates = 0;
    for attribute in sdp.attributes.iter().chain(
        sdp.media_descriptions
            .iter()
            .flat_map(|media| &media.attributes),
    ) {
        if attribute.key == "candidate" {
            let value = attribute
                .value
                .as_deref()
                .ok_or("missing ICE candidate value")?;
            let candidate =
                unmarshal_candidate(value).map_err(|_| "invalid local ICE candidate")?;
            require(
                candidate.candidate_type() == CandidateType::Host
                    && candidate.network_type() == NetworkType::Udp4
                    && candidate.address().parse::<IpAddr>() == Ok(LOOPBACK)
                    && candidate.port() != 0,
                "ICE SDP contains a candidate other than IPv4 loopback UDP host",
            )?;
            candidates += 1;
        }
    }
    require(
        candidates > 0,
        "no IPv4 loopback host ICE candidate gathered",
    )
}

async fn gather(
    peer: &RTCPeerConnection,
    description: RTCSessionDescription,
) -> ProbeResult<RTCSessionDescription> {
    let mut done = peer.gathering_complete_promise().await;
    peer.set_local_description(description).await?;
    done.recv().await;
    let description = peer.local_description().await.ok_or("missing local SDP")?;
    verify_loopback_sdp(&description)?;
    Ok(description)
}

async fn connect(sender: &RTCPeerConnection, receiver: &RTCPeerConnection) -> ProbeResult<()> {
    receiver
        .set_remote_description(gather(sender, sender.create_offer(None).await?).await?)
        .await?;
    sender
        .set_remote_description(gather(receiver, receiver.create_answer(None).await?).await?)
        .await?;
    loop {
        use RTCPeerConnectionState::{Closed, Connected, Failed};
        let states = [sender.connection_state(), receiver.connection_state()];
        require(
            !states.iter().any(|state| matches!(state, Closed | Failed)),
            "peer connection failed",
        )?;
        if states == [Connected, Connected] {
            break;
        }
        sleep(Duration::from_millis(10)).await;
    }

    for peer in [sender, receiver] {
        let transport = peer.sctp().transport();
        let pair = transport
            .ice_transport()
            .get_selected_candidate_pair()
            .await
            .ok_or("no selected ICE pair")?;
        for candidate in [pair.local, pair.remote] {
            require(
                candidate.typ == RTCIceCandidateType::Host
                    && candidate.protocol == RTCIceProtocol::Udp
                    && candidate.address.parse::<IpAddr>() == Ok(LOOPBACK)
                    && candidate.port != 0,
                "selected ICE pair is not IPv4 loopback UDP host/host",
            )?;
        }
    }
    Ok(())
}

fn samples(encoded_first: Option<Vec<u8>>) -> [Sample; 3] {
    let mut large_idr = vec![0, 0, 0, 1, 0x65];
    large_idr.resize(2_405, 0x5a);
    let first_duration = if encoded_first.is_some() {
        Duration::from_nanos(16_666_667)
    } else {
        Duration::from_millis(40)
    };
    let first_access_unit = match encoded_first {
        Some(encoded) => encoded.into(),
        None => large_idr.into(),
    };
    [
        Sample {
            data: first_access_unit,
            duration: first_duration,
            ..Default::default()
        },
        Sample {
            data: (&[0, 0, 0, 1, 0x41, 0x88, 0x54, 0x80][..]).into(),
            duration: Duration::from_millis(20),
            ..Default::default()
        },
        Sample {
            data: (&[0, 0, 0, 1, 0x41, 0x9a, 0x46, 0x80][..]).into(),
            duration: Duration::from_millis(40),
            ..Default::default()
        },
    ]
}

fn rtp_ticks_for_duration(duration: Duration) -> u32 {
    ((duration.as_nanos() * u128::from(CLOCK_RATE)) / 1_000_000_000) as u32
}

fn sample_timestamp_deltas(samples: &[Sample; 3]) -> [u32; 2] {
    [
        rtp_ticks_for_duration(samples[0].duration),
        rtp_ticks_for_duration(samples[1].duration),
    ]
}

async fn verify_rtp(
    track: &TrackRemote,
    expected: &[Sample; 3],
    require_large_idr_fu_a: bool,
) -> ProbeResult<[usize; 3]> {
    let codec = track.codec();
    require(
        codec
            .capability
            .mime_type
            .eq_ignore_ascii_case(MIME_TYPE_H264)
            && codec.capability.clock_rate == CLOCK_RATE
            && codec
                .capability
                .sdp_fmtp_line
                .split(';')
                .any(|item| item.trim() == "packetization-mode=1")
            && codec.payload_type == PAYLOAD_TYPE,
        "did not negotiate H.264 at 90 kHz in packetization mode 1",
    )?;

    let mut counts = [0; 3];
    let mut previous_timestamp: Option<u32> = None;
    let mut previous_sequence: Option<u16> = None;
    for (index, sample) in expected.iter().enumerate() {
        let require_fu_a = index == 0 && require_large_idr_fu_a;
        let require_single_packet = index > 0;
        let mut timestamp = None;
        let mut reconstructed = Vec::new();
        let mut depacketizer = H264Packet::default();
        loop {
            let (packet, _) = track.read_rtp().await?;
            let header = packet.header;
            let count = &mut counts[index];
            *count += 1;
            require(
                *count <= MAX_RTP_PACKETS_PER_ACCESS_UNIT,
                "too many RTP packets without an access-unit marker",
            )?;
            require(
                header.version == 2
                    && header.payload_type == PAYLOAD_TYPE
                    && header.ssrc == track.ssrc(),
                "unexpected RTP stream header",
            )?;
            if let Some(sequence) = previous_sequence.replace(header.sequence_number) {
                require(
                    sequence.wrapping_add(1) == header.sequence_number,
                    "RTP sequence discontinuity",
                )?;
            }
            require(
                *timestamp.get_or_insert(header.timestamp) == header.timestamp,
                "RTP timestamp changed before the access-unit marker",
            )?;

            if require_fu_a {
                require(
                    packet.payload.len() > 2 && packet.payload[0] & 0x1f == 28,
                    "large IDR was not split into H.264 FU-A packets",
                )?;
                let fu_header = packet.payload[1];
                require(
                    fu_header & 0x1f == 5
                        && (fu_header & 0x80 != 0) == (*count == 1)
                        && (fu_header & 0x40 != 0) == header.marker,
                    "FU-A start/end bits do not match access-unit boundaries",
                )?;
            } else if require_single_packet {
                require(
                    *count == 1 && header.marker,
                    "small access unit must have one marked RTP packet",
                )?;
            } else {
                require(!packet.payload.is_empty(), "empty H.264 RTP payload")?;
            }
            reconstructed.extend_from_slice(&depacketizer.depacketize(&packet.payload)?);
            if header.marker {
                require(
                    !require_fu_a || *count > 1,
                    "large access unit had no continuation packet",
                )?;
                require(
                    reconstructed.as_slice() == sample.data.as_ref(),
                    "RTP did not round-trip the Annex-B bytes",
                )?;
                if let Some(previous) = previous_timestamp.replace(header.timestamp) {
                    require(
                        header.timestamp.wrapping_sub(previous)
                            == rtp_ticks_for_duration(expected[index - 1].duration),
                        "unexpected 90 kHz RTP timestamp delta",
                    )?;
                }
                break;
            }
        }
    }
    Ok(counts)
}

async fn exchange(
    sender: &RTCPeerConnection,
    receiver: &RTCPeerConnection,
    encoded_first: Option<Vec<u8>>,
) -> ProbeResult<([usize; 3], [u32; 2])> {
    let (remote_track, mut incoming) = mpsc::channel(1);
    receiver.on_track(Box::new(move |track, _, _| {
        let _ = remote_track.try_send(track);
        Box::pin(async {})
    }));
    let track = Arc::new(TrackLocalStaticSample::new(
        h264(),
        "synthetic-h264".into(),
        "loopback".into(),
    ));
    let transceiver = sender
        .add_transceiver_from_track(
            track.clone(),
            Some(RTCRtpTransceiverInit {
                direction: RTCRtpTransceiverDirection::Sendonly,
                send_encodings: Vec::new(),
            }),
        )
        .await?;
    let rtp_sender = transceiver.sender().await;
    let drain_rtcp = tokio::spawn(async move { while rtp_sender.read_rtcp().await.is_ok() {} });

    let result = async {
        timeout(DEADLINE, connect(sender, receiver))
            .await
            .map_err(|_| "loopback ICE/DTLS negotiation timed out")??;
        timeout(DEADLINE, async {
            let require_large_idr_fu_a = encoded_first.is_none();
            let expected = samples(encoded_first);
            for sample in &expected {
                track.write_sample(sample).await?;
            }
            let remote = incoming
                .recv()
                .await
                .ok_or("remote track was not delivered")?;
            let counts = verify_rtp(&remote, &expected, require_large_idr_fu_a).await?;
            Ok((counts, sample_timestamp_deltas(&expected)))
        })
        .await
        .map_err(|_| "H.264 RTP write/receive timed out")?
    }
    .await;
    drain_rtcp.abort();
    result
}

fn read_annex_b(path: &str) -> ProbeResult<Vec<u8>> {
    let file = fs::File::open(path)?;
    let metadata = file.metadata()?;
    if metadata.len() == 0 || metadata.len() > MAX_ANNEX_B_INPUT_BYTES as u64 {
        return Err("MFT input must be non-empty and no larger than 16 MiB".into());
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(MAX_ANNEX_B_INPUT_BYTES as u64 + 1)
        .read_to_end(&mut bytes)?;
    if !valid_annex_b_input(&bytes) {
        return Err(
            "MFT input must be Annex-B and within the 16 MiB / 17,000-packet probe limits".into(),
        );
    }
    Ok(bytes)
}

fn valid_annex_b_input(bytes: &[u8]) -> bool {
    !bytes.is_empty()
        && bytes.len() <= MAX_ANNEX_B_INPUT_BYTES
        && (bytes.starts_with(&[0, 0, 1]) || bytes.starts_with(&[0, 0, 0, 1]))
        && estimate_annex_b_packet_count(bytes)
            .is_some_and(|count| count <= MAX_RTP_PACKETS_PER_ACCESS_UNIT)
}

fn find_annex_b_start_code(bytes: &[u8], from: usize) -> Option<(usize, usize)> {
    let mut index = from;
    while index.checked_add(2)? < bytes.len() {
        if bytes[index] == 0 && bytes[index + 1] == 0 {
            if index + 3 < bytes.len() && bytes[index + 2] == 0 && bytes[index + 3] == 1 {
                return Some((index, 4));
            }
            if bytes[index + 2] == 1 {
                return Some((index, 3));
            }
        }
        index += 1;
    }
    None
}

fn estimate_annex_b_packet_count(bytes: &[u8]) -> Option<usize> {
    let (mut start, mut prefix_length) = find_annex_b_start_code(bytes, 0)?;
    let mut nal_start = start.checked_add(prefix_length)?;
    let mut packet_count = 0usize;
    loop {
        if let Some((next_start, next_prefix_length)) = find_annex_b_start_code(bytes, nal_start) {
            let nal_length = next_start.checked_sub(nal_start)?;
            if nal_length == 0 {
                return None;
            }
            packet_count =
                packet_count.checked_add(nal_length.div_ceil(MIN_H264_BYTES_PER_RTP_PACKET))?;
            start = next_start;
            prefix_length = next_prefix_length;
            nal_start = start.checked_add(prefix_length)?;
        } else {
            let nal_length = bytes.len().checked_sub(nal_start)?;
            if nal_length == 0 {
                return None;
            }
            return packet_count.checked_add(nal_length.div_ceil(MIN_H264_BYTES_PER_RTP_PACKET));
        }
    }
}

#[cfg(test)]
mod probe_input_tests {
    use super::{
        rtp_ticks_for_duration, sample_timestamp_deltas, samples, valid_annex_b_input,
        MAX_ANNEX_B_INPUT_BYTES, MAX_RTP_PACKETS_PER_ACCESS_UNIT,
    };
    use std::time::Duration;

    #[test]
    fn annex_b_input_accepts_three_and_four_byte_prefixes() {
        assert!(valid_annex_b_input(&[0, 0, 1, 0x65, 0x88]));
        assert!(valid_annex_b_input(&[0, 0, 0, 1, 0x65, 0x88]));
    }

    #[test]
    fn annex_b_input_rejects_empty_and_unframed_bytes() {
        assert!(!valid_annex_b_input(&[]));
        assert!(!valid_annex_b_input(&[0x65, 0x88]));
        assert!(!valid_annex_b_input(&[0x11, 0, 0, 1, 0x65, 0x88]));
    }

    #[test]
    fn rtp_ticks_preserve_default_and_mft_frame_cadence() {
        assert_eq!(rtp_ticks_for_duration(Duration::from_millis(40)), 3_600);
        assert_eq!(
            rtp_ticks_for_duration(Duration::from_nanos(16_666_667)),
            1_500
        );
        assert_eq!(sample_timestamp_deltas(&samples(None)), [3_600, 1_800]);
        assert_eq!(
            sample_timestamp_deltas(&samples(Some(vec![0, 0, 1, 0x65, 0x88]))),
            [1_500, 1_800]
        );
    }

    #[test]
    fn packet_limit_covers_the_maximum_access_unit_budget() {
        assert!(RTP_PACKETIZATION_MARGIN_BYTES >= RTP_HEADER_BYTES + H264_FU_HEADER_BYTES);
        assert_eq!(MIN_H264_BYTES_PER_RTP_PACKET, 1_000);
        assert!(
            MAX_RTP_PACKETS_PER_ACCESS_UNIT
                >= MAX_ANNEX_B_INPUT_BYTES.div_ceil(MIN_H264_BYTES_PER_RTP_PACKET)
        );
    }

    #[test]
    fn packet_limit_rejects_annex_b_with_too_many_short_nals() {
        let mut input = Vec::with_capacity(5 * (MAX_RTP_PACKETS_PER_ACCESS_UNIT + 1));
        for _ in 0..=MAX_RTP_PACKETS_PER_ACCESS_UNIT {
            input.extend_from_slice(&[0, 0, 1, 0x41, 0x55]);
        }
        assert!(!valid_annex_b_input(&input));
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> ProbeResult<()> {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    let encoded_first = match arguments.as_slice() {
        [] => None,
        [flag, path] if flag == "--annex-b" => Some(read_annex_b(path)?),
        _ => return Err("expected no arguments or --annex-b <mft-output-path>".into()),
    };
    let sender = loopback_api()?
        .new_peer_connection(RTCConfiguration::default())
        .await?;
    let receiver = loopback_api()?
        .new_peer_connection(RTCConfiguration::default())
        .await?;
    let exchange_result = exchange(&sender, &receiver, encoded_first).await;
    let close_result = timeout(Duration::from_secs(3), async {
        tokio::join!(sender.close(), receiver.close())
    })
    .await;
    let (counts, timestamp_deltas) = exchange_result?;
    let (sender_closed, receiver_closed) = close_result.map_err(|_| "peer shutdown timed out")?;
    sender_closed?;
    receiver_closed?;
    println!(
        "PASS: two native peers; ICE UDP host/host on 127.0.0.1; H.264/90000 packetization-mode=1"
    );
    println!("PASS: 3 Annex-B access units byte-exact over RTP; packets per unit = {counts:?}; final-packet markers verified");
    println!("PASS: optional first access unit may come from one MFT-exported synthetic sample; no decode, desktop capture, or production path is exercised");
    println!(
        "PASS: RTP timestamp deltas = {timestamp_deltas:?} ticks; no decoding or capture performed"
    );
    Ok(())
}
