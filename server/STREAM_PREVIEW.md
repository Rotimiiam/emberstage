# Incoming program preview

The preview monitors an admitted encoder feed. Receiving video does not mean a YouTube or Facebook destination is live. Mute, volume and pause affect only this browser's monitor, not outgoing program audio.

## Runtime contract

`STREAM_PREVIEW_ENABLED` defaults to false. Source custody begins only after the existing publish-admission checks and activation claim. The raw ingest name stays in memory; playback URLs, filenames, metadata and the database never contain it. Preview workers are separate from destination workers and usage accounting.

Only signed owner/operator web sessions can read preview status or media. Starting a viewer requires the existing CSRF token. Every read checks workspace, source hash, active device, paid/session expiry and viewer lease. Device bearers, foreign origins, old generations, remote playlist URIs and filesystem links are refused. Expiry of an `ep_` starting capability does not revoke an already-admitted live session.

The server copy-remuxes H.264 8-bit 4:2:0 video and optional AAC-LC audio into MPEG-TS HLS. Unsupported input fails the monitor without changing the real relay; no transcoding fallback exists. Safari uses native HLS, while other supported browsers use the locally served hls.js 1.7.4 light bundle. Rebuild its public artifact and accompanying Apache license with `npm run build:preview-player`.

## Resource and lifecycle limits

At most two remux/startup slots and two signed-session viewers per stream are allowed. Media GETs renew a 30-second lease; no heartbeat POST is needed. Leaving the view or pausing unloads the player, allowing the worker to expire. Stop, device/entitlement invalidation and shutdown remove source custody and private media. Restart cannot recover a raw ingest name: reconnect the encoder.

The service must own a private 64-MiB tmpfs at `/run/emberstage-preview`. Startup refuses disk-backed or permissive storage. Each child has a 16-MiB file limit, 128-MiB data limit and 512-MiB address-space limit. Media reads have an eight-second deadline and bounded concurrency. Failures impose a five-second cooldown and a maximum of three failed runs per minute; failed cleanup retains its slot until termination is proven.

HLS has ordinary segment delay. The anticipated 6–10 seconds is not a measured promise. Viewing consumes full-bitrate egress: approximately 2.7 GB/hour per viewer at 6 Mbps, excluding protocol overhead.

## Deployment boundary

The RTMPS and preview service snippets in `deploy/personal-aws/` are templates, not deployment commands. Production needs the verified ABI-matching nginx stream module, the approved single-worker profile and the private service tmpfs. RTMPS uses port 8443; existing HTTPS on 443 and private RTMP on 1935 remain separate.

The TLS proxy binds its upstream connection to `127.0.0.2`; nginx-rtmp allows playback only from exact `127.0.0.1`. This keeps public TLS readers distinct from local remux/relay readers. Do not use transparent binding or broaden the play ACL to `127/8`. Prove rejection using a valid, actively admitted stream, not a missing stream or failed handshake. Publish authorization still comes from the application callback, never the proxy address.

An approved cutover must advertise the public encoder endpoint through `RTMP_INGEST_BASE_URL=rtmps://live.emberstage.live:8443/live`. Keep `CONTRIBUTION_INGEST_URL` on the local RTMP endpoint for preview/destination readers; changing it to the TLS ingress would correctly deny their playback.

Before activation, rehearse actual RTMPS admission, the selected nginx worker profile, copy relay, authenticated HLS video/audio decode and resource/lifecycle failures in isolated Linux namespaces using synthetic data. Preserve unrelated release files, database, secrets, SES/Nango, service settings and protected timers. Configuration/network activation requires a freshly bound reviewed cutover; no full-main deployment or old-database restore.

Local evidence: 382 server tests passed, including signed-session preview denials, source/lease bounds, signal-exit cleanup, retry limits and existing admission/auth/organization regressions. The bounded independent review found its three lifecycle blockers resolved. Chrome decoded a synthetic H.264/AAC loopback feed through the actual locally served light bundle. Both-theme CSS layouts were checked at 1280, 960, 390 and 320 pixels, including a 320-by-360 scrolling dialog; narrow-fixture actions required DOM fallback because browser iframe targeting was inconsistent. App.js CodeScene is 6.74. Real Safari acceptance remains unperformed.

Target Linux evidence: sealed-guest run `emberstage-preview-single-worker-79f4b50-v30` passed every single-worker stage using source `79f4b50`, preserved live dependencies and Node 24.22.3. This includes real signed-session authentication/admission, RTMPS forwarding, credential-bound public-play ACL denial, destination and authenticated HLS H.264/AAC decoding, two shared viewers/third-viewer refusal, authorization/billing denials, idle cleanup, signal-exit cleanup/cooldown, admission TTL, identity-bound publisher disconnect, device revocation, and actual `src/index.js` shutdown/restart. No production accounts or broadcasts were used. The receipt deliberately returns `INCOMPLETE`/exit 2 because the separate two-worker gate did not pass; `single_worker_full_encoder_flow` is `PASS` and there are no failed gates. Injected SIGXFSZ is not proof of actual file-limit exhaustion; timing/egress measurements and real Safari playback are not claimed.

### Installed multi-worker blocker

The isolated target-runtime test found that Ubuntu's dynamic RTMP module `1:1.2.2+dfsg-5build1` with nginx `1.24.0-2ubuntu7.21` creates both auto-push UNIX listeners but registers neither with its worker's epoll interest set. Both TCP listeners are registered; only the publisher's worker serves decoded video. Socket existence and `rtmp_auto_push on` therefore do not establish replication. A `multi_accept on` comparison did not fix it.

The two-worker acceptance gate remains incomplete. The passing single-worker rehearsal is a workaround, not a repair or a two-worker pass. On December 3 the owner explicitly selected **Deploy single-worker**, authorizing the global nginx HTTP/TLS worker change from two to one, reduced concurrency and brief service interruption.

The authorized cutover is now finalized as release `17c56c7638252a654ab55f4f225b84d683c121450437aa6744a6093af2fffec0`. Preview is enabled and public RTMPS8443 is reachable with the expected certificate. Actual service-namespace storage, single-worker listeners, exact public assets, protected configuration/dependencies and all pre-cutover database rows passed verification. No production broadcast was started for acceptance. See `deploy/personal-aws/README.md` for consumed bindings, network rule and retained code/config recovery evidence.
