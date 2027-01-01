#!/usr/bin/env node
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

// Post-publish truth check for the delegated Registry flow. The release
// service currently ends successful publishes in RELEASE_CONFLICT
// (emdash-cms/emdash#4159): the intent writes the release record, then
// reconciliation judges that same record a conflict, failing the job.
// This verifier asks the publisher PDS directly whether the record for
// the selector version exists and carries exactly the bundle bytes
// this job prepared (same multihash checksum the Registry records).
// The publish step stays fail-closed: the job only passes when the
// Registry record matches, whatever the intent reported.
const RELEASE_COLLECTION = "com.emdashcms.experimental.package.release";
const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

export function computePackageChecksum(bytes) {
	const digest = createHash("sha256").update(bytes).digest();
	const multihash = Buffer.concat([Buffer.from([0x12, 0x20]), digest]);
	let bits = 0;
	let value = 0;
	let out = "";
	for (const byte of multihash) {
		value = (value << 8) | byte;
		bits += 8;
		while (bits >= 5) {
			out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
			bits -= 5;
		}
	}
	if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
	return `b${out}`;
}

export function parseSelector(selector) {
	const at = selector?.lastIndexOf("@") ?? -1;
	if (at <= 0 || at === selector.length - 1) return null;
	return { slug: selector.slice(0, at), version: selector.slice(at + 1) };
}

export function recordMatches(value, expected) {
	const reasons = [];
	if (!value || typeof value !== "object") return { ok: false, reasons: ["record is not an object"] };
	if (value.package !== expected.slug) reasons.push(`package is ${JSON.stringify(value.package)}`);
	if (value.version !== expected.version) reasons.push(`version is ${JSON.stringify(value.version)}`);
	const artifact = value.artifacts?.package;
	if (!artifact || typeof artifact !== "object") {
		reasons.push("artifacts.package is missing");
	} else {
		if (artifact.checksum !== expected.checksum) reasons.push("package checksum differs");
		if (artifact.blob?.size !== expected.size) reasons.push("package blob size differs");
		if (artifact.blob?.mimeType !== "application/gzip") reasons.push("package blob is not gzip");
	}
	reasons.push(...listingMediaDifferences(value, expected.media));
	return { ok: reasons.length === 0, reasons };
}

// A retry on a version tag whose release is already listed cannot compare a
// rebuild (a fresh build has not matched the published bytes). It checks the
// record names this repository's release workflow at this tag, downloads the
// published archive, and checks it against the record's own checksum; the
// workflow then verifies that archive's signed GitHub build attestation.
export function listedRecordMatches(value, expected) {
	const reasons = [];
	if (!value || typeof value !== "object") return { ok: false, reasons: ["record is not an object"] };
	if (value.package !== expected.slug) reasons.push(`package is ${JSON.stringify(value.package)}`);
	if (value.version !== expected.version) reasons.push(`version is ${JSON.stringify(value.version)}`);
	const artifact = value.artifacts?.package;
	if (!artifact?.checksum || artifact.blob?.mimeType !== "application/gzip") reasons.push("package artifact is missing or not gzip");
	const provenance = value.extensions?.["com.emdashcms.experimental.package.releaseExtension"]?.provenance;
	if (provenance?.builderId !== expected.builder) reasons.push(`provenance builder is ${JSON.stringify(provenance?.builderId)}`);
	reasons.push(...listingMediaDifferences(value, expected.media));
	return { ok: reasons.length === 0, reasons };
}

function listingMediaDifferences(value, media) {
  const reasons = [];
  if (!media) return reasons;
  for (const [slot, images] of Object.entries(media)) {
    const published = slot === "screenshots" ? value.artifacts?.screenshots ?? [] : value.artifacts?.[slot] ? [value.artifacts[slot]] : [];
    if (published.length !== images.length) reasons.push(`${slot} count differs`);
    for (let index = 0; index < images.length; index += 1) {
      const actual = published[index];
      const image = images[index];
      if (!actual || actual.checksum !== image.checksum || actual.blob?.size !== image.size || actual.blob?.mimeType !== image.contentType) {
        reasons.push(`${slot}[${index}] media differs`);
      }
    }
  }
  return reasons;
}

export async function expectedListingMedia(manifestPath) {
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const media = {};
  for (const slot of ["icon", "banner", "screenshots"]) {
    const entries = slot === "screenshots" ? manifest.release?.artifacts?.screenshots ?? [] : manifest.release?.artifacts?.[slot] ? [manifest.release.artifacts[slot]] : [];
    media[slot] = await Promise.all(entries.map(async ({ file }) => {
      const bytes = await readFile(file);
      const contentType = /\.webp$/i.test(file) ? "image/webp" : /\.png$/i.test(file) ? "image/png" : "image/jpeg";
      return { checksum: computePackageChecksum(bytes), size: bytes.length, contentType };
    }));
  }
  return media;
}

export async function resolvePdsEndpoint(publisherDid, fetchImpl = fetch) {
	const url = publisherDid.startsWith("did:plc:")
		? `https://plc.directory/${publisherDid}`
		: publisherDid.startsWith("did:web:")
			? `https://${publisherDid.slice("did:web:".length).split(":").join("/")}/.well-known/did.json`
			: null;
	if (!url) throw new Error(`unsupported publisher DID method: ${publisherDid}`);
	const response = await fetchImpl(url);
	if (!response.ok) throw new Error(`DID resolution failed with HTTP ${response.status}`);
	const document = await response.json();
	const service = document?.service?.find((entry) =>
		entry?.id === "#atproto_pds" || entry?.id === `${publisherDid}#atproto_pds`,
	);
	if (!service?.serviceEndpoint) throw new Error("publisher DID has no #atproto_pds service");
	return service.serviceEndpoint;
}

async function fetchReleaseRecord(pds, publisherDid, slug, version, fetchImpl) {
	const url = new URL(`${pds.replace(/\/$/, "")}/xrpc/com.atproto.repo.getRecord`);
	url.searchParams.set("repo", publisherDid);
	url.searchParams.set("collection", RELEASE_COLLECTION);
	url.searchParams.set("rkey", `${slug}:${version}`);
	const response = await fetchImpl(url);
	if (response.status === 400) {
		const body = await response.json().catch(() => null);
		if (body?.error === "RecordNotFound") return null;
	}
	if (!response.ok) throw new Error(`getRecord failed with HTTP ${response.status}`);
	const record = await response.json();
	const expectedUri = `at://${publisherDid}/${RELEASE_COLLECTION}/${slug}:${version}`;
	if (record?.uri !== expectedUri) throw new Error("getRecord returned an unexpected record URI");
	return record;
}

/** The archive the record points at, byte for byte: its checksum and size. */
export function publishedArtifactMatches(value, bytes) {
	const artifact = value?.artifacts?.package;
	const reasons = [];
	if (computePackageChecksum(bytes) !== artifact?.checksum) reasons.push("published archive checksum differs from its record");
	if (bytes.byteLength !== artifact?.blob?.size) reasons.push("published archive size differs from its record");
	return { ok: reasons.length === 0, reasons };
}

const BENIGN_LOCAL_PAX_KEYS = new Set([
	"path",
	"mtime",
	"atime",
	"ctime",
	"uid",
	"gid",
	"uname",
	"gname",
	"LIBARCHIVE.creationtime",
]);

const BENIGN_GLOBAL_PAX_KEYS = new Set([
	"mtime",
	"atime",
	"ctime",
	"uid",
	"gid",
	"uname",
	"gname",
	"comment",
]);

function readTarString(buffer, start, length) {
	const slice = buffer.subarray(start, start + length);
	const zero = slice.indexOf(0);
	return slice.subarray(0, zero === -1 ? slice.length : zero).toString("utf8");
}

function parsePaxHeader(data, headerType) {
	const allowedKeys = headerType === "g" ? BENIGN_GLOBAL_PAX_KEYS : BENIGN_LOCAL_PAX_KEYS;
	let offset = 0;
	let path = null;
	while (offset < data.byteLength) {
		const space = data.indexOf(0x20, offset);
		if (space === -1) throw new Error(`malformed PAX ${headerType} header: missing length delimiter`);
		const lenText = data.subarray(offset, space).toString("ascii");
		if (!/^[1-9]\d*$/u.test(lenText)) {
			throw new Error(`malformed PAX ${headerType} header: invalid length ${JSON.stringify(lenText)}`);
		}
		const byteLen = Number.parseInt(lenText, 10);
		const recordEnd = offset + byteLen;
		if (byteLen <= space - offset + 1 || recordEnd > data.byteLength || data[recordEnd - 1] !== 0x0a) {
			throw new Error(`malformed PAX ${headerType} header: invalid record length ${byteLen}`);
		}
		const record = data.subarray(space + 1, recordEnd - 1).toString("utf8");
		const eq = record.indexOf("=");
		if (eq <= 0) throw new Error(`malformed PAX ${headerType} header: missing key=value separator`);
		const key = record.slice(0, eq);
		const value = record.slice(eq + 1);
		if (!allowedKeys.has(key)) {
			throw new Error(`unsupported PAX ${headerType} header field: ${key}`);
		}
		if (key === "path") {
			if (path !== null) throw new Error(`duplicate PAX ${headerType} path override`);
			path = value;
		}
		offset = recordEnd;
	}
	return { path };
}

function verifyTarHeaderChecksum(header) {
	const rawChecksum = readTarString(header, 148, 8).trim();
	if (!/^[0-7]+$/u.test(rawChecksum)) throw new Error(`invalid tar header checksum: ${JSON.stringify(rawChecksum)}`);
	const recorded = Number.parseInt(rawChecksum, 8);
	let unsignedSum = 0;
	for (let index = 0; index < 512; index += 1) {
		unsignedSum += index >= 148 && index < 156 ? 0x20 : header[index];
	}
	if (unsignedSum !== recorded) throw new Error(`invalid tar header checksum: expected ${unsignedSum}, got ${recorded}`);
}

export function extractTarEntries(gzipBytes) {
	const tar = gunzipSync(gzipBytes);
	if (tar.byteLength % 512 !== 0) throw new Error("tar archive is not 512-byte aligned");
	const entries = new Map();
	let offset = 0;
	let nextPathOverride = null;
	while (offset + 512 <= tar.byteLength) {
		const header = tar.subarray(offset, offset + 512);
		if (header.every((byte) => byte === 0)) break;
		verifyTarHeaderChecksum(header);
		if ((header[124] & 0x80) !== 0) throw new Error("unsupported base-256 tar entry size");
		const rawSize = readTarString(header, 124, 12).trim();
		if (rawSize && !/^[0-7]+$/u.test(rawSize)) throw new Error(`invalid tar entry size: ${rawSize}`);
		const size = rawSize ? Number.parseInt(rawSize, 8) : 0;
		if (!Number.isSafeInteger(size) || size < 0) throw new Error(`invalid tar entry size: ${rawSize}`);
		const typeflag = String.fromCharCode(header[156]);
		const name = readTarString(header, 0, 100);
		const prefix = readTarString(header, 345, 155);
		const dataStart = offset + 512;
		const dataEnd = dataStart + size;
		if (dataEnd > tar.byteLength) throw new Error("truncated tar entry");
		const payload = tar.subarray(dataStart, dataEnd);
		offset = dataStart + Math.ceil(size / 512) * 512;

		if (typeflag === "x") {
			const parsed = parsePaxHeader(payload, "x");
			if (parsed.path !== null) {
				if (nextPathOverride !== null) throw new Error("stacked extended path override in tar archive");
				nextPathOverride = parsed.path;
			}
			continue;
		}
		if (typeflag === "g") {
			parsePaxHeader(payload, "g");
			continue;
		}
		if (typeflag === "L") {
			if (nextPathOverride !== null) throw new Error("stacked extended path override in tar archive");
			nextPathOverride = payload.toString("utf8").replace(/\0+$/u, "");
			continue;
		}
		const rawPath = nextPathOverride ?? (prefix ? `${prefix}/${name}` : name);
		nextPathOverride = null;
		if (typeflag === "5") continue;
		if (typeflag !== "0" && typeflag !== "\0") {
			throw new Error(`unsupported tar entry type ${JSON.stringify(typeflag)} for ${rawPath}`);
		}
		const normalized = rawPath.replace(/^(?:\.\/)+/u, "");
		if (!normalized || normalized.startsWith("/") || normalized.split("/").includes("..")) {
			throw new Error(`unsafe tar entry path: ${rawPath}`);
		}
		if (entries.has(normalized)) throw new Error(`duplicate tar entry: ${normalized}`);
		entries.set(normalized, createHash("sha256").update(payload).digest("hex"));
	}
	if (nextPathOverride !== null) throw new Error("dangling extended path header at end of tar archive");
	return entries;
}

export function tarballContentsMatch(localGzipBytes, remoteGzipBytes) {
	let localEntries;
	let remoteEntries;
	try {
		localEntries = extractTarEntries(localGzipBytes);
		remoteEntries = extractTarEntries(remoteGzipBytes);
	} catch (error) {
		return { ok: false, reasons: [`could not inspect tar contents: ${error instanceof Error ? error.message : String(error)}`] };
	}
	const localPaths = [...localEntries.keys()].sort();
	const remotePaths = [...remoteEntries.keys()].sort();
	if (localPaths.length === 0) return { ok: false, reasons: ["prepared tarball is empty"] };
	const reasons = [];
	for (const path of localPaths) {
		if (!remoteEntries.has(path)) reasons.push(`missing in published tarball: ${path}`);
		else if (remoteEntries.get(path) !== localEntries.get(path)) reasons.push(`entry contents differ: ${path}`);
	}
	for (const path of remotePaths) {
		if (!localEntries.has(path)) reasons.push(`extra in published tarball: ${path}`);
	}
	return { ok: reasons.length === 0, reasons };
}

export async function fetchReleaseBlob(pds, publisherDid, cid, fetchImpl = fetch) {
	const url = new URL(`${pds.replace(/\/$/, "")}/xrpc/com.atproto.sync.getBlob`);
	url.searchParams.set("did", publisherDid);
	url.searchParams.set("cid", cid);
	const response = await fetchImpl(url);
	if (!response.ok) throw new Error(`getBlob failed with HTTP ${response.status}`);
	return Buffer.from(await response.arrayBuffer());
}

async function fetchPublishedArtifact(pds, publisherDid, value, fetchImpl) {
	const cid = value?.artifacts?.package?.blob?.ref?.$link;
	if (typeof cid !== "string" || !cid) throw new Error("record has no package blob");
	return fetchReleaseBlob(pds, publisherDid, cid, fetchImpl);
}

export async function verifyPdsRelease({
	publisherDid,
	slug,
	version,
	bundleFile,
	mediaManifest,
	attempts = 20,
	delayMs = 15_000,
	fetchImpl = fetch,
}) {
	const bytes = await readFile(bundleFile);
	const expected = {
		slug,
		version,
		checksum: computePackageChecksum(bytes),
		size: bytes.byteLength,
		...(mediaManifest ? { media: await expectedListingMedia(mediaManifest) } : {}),
	};
	const pds = await resolvePdsEndpoint(publisherDid, fetchImpl);

	for (let attempt = 1; attempt <= attempts; attempt += 1) {
		const record = await fetchReleaseRecord(pds, publisherDid, slug, version, fetchImpl);
		if (record) {
			const result = recordMatches(record.value, expected);
			if (result.ok) {
				console.log(
					`registry_release_verified=${slug}@${version} uri=${record.uri} cid=${record.cid} checksum=${expected.checksum}`,
				);
				return;
			}
			const checksumOrSizeOnly = result.reasons.every(
				(reason) => reason === "package checksum differs" || reason === "package blob size differs",
			);
			const artifact = record.value?.artifacts?.package;
			const blobCid = artifact?.blob?.ref?.$link;
			if (checksumOrSizeOnly && typeof blobCid === "string" && blobCid.length > 0) {
				try {
					const remoteBytes = await fetchReleaseBlob(pds, publisherDid, blobCid, fetchImpl);
					const integrity = publishedArtifactMatches(record.value, remoteBytes);
					if (!integrity.ok) {
						console.error(
							`::error::Registry record for ${slug}@${version} failed content fallback verification: ${integrity.reasons.join("; ")}`,
						);
						process.exit(1);
					}
					const contentMatch = tarballContentsMatch(bytes, remoteBytes);
					if (contentMatch.ok) {
						console.log(
							`registry_release_verified=${slug}@${version} uri=${record.uri} cid=${record.cid} checksum=${artifact.checksum} match=tarball-contents`,
						);
						return;
					}
					console.error(
						`::error::Registry record for ${slug}@${version} does not match the prepared bundle: ${contentMatch.reasons.join("; ")}`,
					);
					process.exit(1);
				} catch (error) {
					console.error(
						`::error::Registry record for ${slug}@${version} failed content fallback verification: ${error instanceof Error ? error.message : String(error)}`,
					);
					process.exit(1);
				}
			}
			console.error(
				`::error::Registry record for ${slug}@${version} does not match the prepared bundle: ${result.reasons.join("; ")}`,
			);
			process.exit(1);
		}
		if (attempt < attempts) {
			await new Promise((resolve) => setTimeout(resolve, delayMs));
		}
	}

	console.error(
		`::error::Registry record for ${slug}@${version} did not appear within ${attempts} attempts.`,
	);
	process.exit(1);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const [publisherDid, selector, bundleFile, builder, publishedFile] = process.argv.slice(2);
	const mediaIndex = process.argv.indexOf("--media-manifest");
	const mediaManifest = mediaIndex < 0 ? undefined : process.argv[mediaIndex + 1];
	const parsed = parseSelector(selector);
	const listed = bundleFile === "--listed";
	if (!publisherDid || !parsed || !bundleFile || (listed && (!builder || !publishedFile))) {
		console.error("usage: verify-registry-release.mjs <publisher-did> <slug@version> <bundle-file | --listed <builder-id> <published-file>>");
		process.exit(2);
	}
	if (!listed) {
		await verifyPdsRelease({
			publisherDid,
			slug: parsed.slug,
			version: parsed.version,
			bundleFile,
			mediaManifest,
		});
		process.exit(0);
	}
	const media = mediaManifest ? await expectedListingMedia(mediaManifest) : undefined;
	const expected = { slug: parsed.slug, version: parsed.version, builder, media };
	const pds = await resolvePdsEndpoint(publisherDid);
	const deadline = Date.now() + 5 * 60_000;
	for (;;) {
		const record = await fetchReleaseRecord(pds, publisherDid, parsed.slug, parsed.version, fetch);
		if (record) {
			let result = listedRecordMatches(record.value, expected);
			if (result.ok) {
				const published = await fetchPublishedArtifact(pds, publisherDid, record.value, fetch);
				result = publishedArtifactMatches(record.value, published);
				if (result.ok) await writeFile(publishedFile, published);
			}
			if (result.ok) {
				console.log(
					`registry_release_verified=${parsed.slug}@${parsed.version} uri=${record.uri} cid=${record.cid} builder=${builder}`,
				);
				break;
			}
			console.error(
				`::error::Registry record for ${parsed.slug}@${parsed.version} does not match this tag's release: ${result.reasons.join("; ")}`,
			);
			process.exit(1);
		}
		if (Date.now() >= deadline) {
			console.error(
				`::error::Registry record for ${parsed.slug}@${parsed.version} did not appear within 5 minutes`,
			);
			process.exit(1);
		}
		await new Promise((resolve) => setTimeout(resolve, 15_000));
	}
}
