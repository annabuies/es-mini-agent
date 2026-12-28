'use strict';

const crypto = require('crypto');
const fsp = require('fs/promises');
const path = require('path');
const { redact } = require('./webhook-outbox');

const DEFAULT_SIZE_BYTES = 300 * 1024 * 1024;
const PART_SIZE_BYTES = 25 * 1024 * 1024;
const RECORDING_CHECK_INTERVAL_MS = 500;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sha256hex(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function hmac(keyPart, data) {
  return crypto.createHmac('sha256', keyPart).update(data, 'utf8').digest();
}

function normalizeEndpoint(endpoint) {
  const raw = String(endpoint || '').trim().replace(/\/+$/, '');
  if (!raw) throw new Error('storage endpoint is required');
  if (/^https?:\/\//i.test(raw)) return raw;
  return 'https://' + raw;
}

function encodeRfc3986(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase());
}

function encodePath(value) {
  return String(value || '')
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

function buildCanonicalQueryString(query) {
  const pairs = [];
  const src = query && typeof query === 'object' ? query : {};
  for (const key of Object.keys(src)) {
    const raw = src[key];
    if (raw === undefined || raw === null) continue;
    if (Array.isArray(raw)) {
      for (const item of raw) {
        pairs.push([encodeRfc3986(key), encodeRfc3986(String(item == null ? '' : item))]);
      }
      continue;
    }
    pairs.push([encodeRfc3986(key), encodeRfc3986(String(raw))]);
  }
  pairs.sort((a, b) => {
    if (a[0] === b[0]) return a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0;
    return a[0] < b[0] ? -1 : 1;
  });
  return pairs.map(([k, v]) => k + '=' + v).join('&');
}

function amzNow() {
  const iso = new Date().toISOString();
  const amzDate = iso.replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const dateStamp = amzDate.slice(0, 8);
  return { amzDate, dateStamp };
}

function truncateDetail(value) {
  const s = typeof value === 'string' ? value : String(value || '');
  return s.length > 300 ? s.slice(0, 300) : s;
}

function toSafeFileName(value) {
  return String(value || '')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+/, '')
    .slice(0, 180) || 'r2_dummy_upload';
}

function contentTypeForKey(key) {
  const lower = String(key || '').toLowerCase();
  if (lower.endsWith('.mkv')) return 'video/x-matroska';
  if (lower.endsWith('.mp4')) return 'video/mp4';
  if (lower.endsWith('.m4a')) return 'audio/mp4';
  if (lower.endsWith('.aac')) return 'audio/aac';
  if (lower.endsWith('.wav')) return 'audio/wav';
  if (lower.endsWith('.mov')) return 'video/quicktime';
  return null;
}

async function readJsonFile(filePath) {
  try {
    const raw = await fsp.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    throw e;
  }
}

async function writeJsonFileAtomic(filePath, value) {
  const dir = path.dirname(filePath);
  await fsp.mkdir(dir, { recursive: true });
  const tmpPath = filePath + '.tmp';
  await fsp.writeFile(tmpPath, JSON.stringify(value, null, 2), 'utf8');
  await fsp.rename(tmpPath, filePath);
}

async function removeFileIfExists(filePath) {
  try {
    await fsp.unlink(filePath);
  } catch (e) {
    if (!e || e.code !== 'ENOENT') throw e;
  }
}

function normalizeCompletedParts(parts) {
  const map = new Map();
  if (!Array.isArray(parts)) return [];
  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    const partNumber = Number(part.partNumber);
    if (!Number.isInteger(partNumber) || partNumber <= 0) continue;
    const etag = typeof part.etag === 'string' ? part.etag : '';
    if (!etag) continue;
    map.set(partNumber, etag);
  }
  return Array.from(map.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([partNumber, etag]) => ({ partNumber, etag }));
}

function bytesUploadedForParts(partsCompleted, sizeBytes, partSize) {
  let sum = 0;
  for (const part of partsCompleted) {
    const n = part.partNumber;
    const start = (n - 1) * partSize;
    const end = Math.min(sizeBytes, start + partSize);
    if (end > start) sum += (end - start);
  }
  return sum;
}

async function ensureDummyFile(filePath, sizeBytes) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  try {
    const st = await fsp.stat(filePath);
    if (st.isFile() && st.size === sizeBytes) return;
  } catch (e) {
    if (!e || e.code !== 'ENOENT') throw e;
  }

  await removeFileIfExists(filePath);

  const handle = await fsp.open(filePath, 'w');
  const pattern = Buffer.alloc(Math.min(4 * 1024 * 1024, sizeBytes), 0xAB);
  let written = 0;
  try {
    while (written < sizeBytes) {
      const len = Math.min(pattern.length, sizeBytes - written);
      await handle.write(pattern, 0, len, written);
      written += len;
    }
  } finally {
    await handle.close();
  }
}

async function readResponseTextSafe(res) {
  try {
    return await res.text();
  } catch (_) {
    return '';
  }
}

function buildStateFromParts(uploadId, key, partSize, totalParts, completedParts) {
  return {
    uploadId,
    key,
    partSize,
    totalParts,
    completedParts: normalizeCompletedParts(completedParts),
  };
}

function makeAbortError() {
  const err = new Error('upload_aborted_by_request');
  err.code = 'aborted';
  return err;
}

function isAbortError(err) {
  return !!(err && err.code === 'aborted');
}

function signS3Request({
  method,
  key,
  query,
  accessKeyId,
  secretAccessKey,
  sessionToken = null,
  bucket,
  endpoint,
  region = 'auto',
}) {
  const verb = String(method || '').toUpperCase();
  if (!verb) throw new Error('method is required');
  if (!accessKeyId || !secretAccessKey || !bucket || !endpoint) {
    throw new Error('r2 signing config missing required fields');
  }

  const endpointNoSlash = normalizeEndpoint(endpoint);
  const endpointUrl = new URL(endpointNoSlash);
  const host = endpointUrl.host;
  const normalizedKey = String(key || '').replace(/^\/+/, '');
  const canonicalUri = '/' + encodePath(String(bucket)) + '/' + encodePath(normalizedKey);
  const canonicalQueryString = buildCanonicalQueryString(query);

  const { amzDate, dateStamp } = amzNow();
  let canonicalHeaders = 'host:' + host + '\n'
    + 'x-amz-content-sha256:UNSIGNED-PAYLOAD\n'
    + 'x-amz-date:' + amzDate + '\n';
  let signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
  if (sessionToken) {
    canonicalHeaders += 'x-amz-security-token:' + String(sessionToken) + '\n';
    signedHeaders += ';x-amz-security-token';
  }
  const canonicalRequest = [
    verb,
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    'UNSIGNED-PAYLOAD',
  ].join('\n');

  const credentialScope = dateStamp + '/' + String(region || 'auto') + '/s3/aws4_request';
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256hex(canonicalRequest),
  ].join('\n');

  const kDate = hmac(Buffer.from('AWS4' + secretAccessKey, 'utf8'), dateStamp);
  const kRegion = hmac(kDate, String(region || 'auto'));
  const kService = hmac(kRegion, 's3');
  const kSigning = hmac(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  const authorization = 'AWS4-HMAC-SHA256 '
    + 'Credential=' + accessKeyId + '/' + credentialScope + ', '
    + 'SignedHeaders=' + signedHeaders + ', '
    + 'Signature=' + signature;

  const url = endpointNoSlash + canonicalUri + (canonicalQueryString ? ('?' + canonicalQueryString) : '');

  const headers = {
    host,
    'x-amz-content-sha256': 'UNSIGNED-PAYLOAD',
    'x-amz-date': amzDate,
    Authorization: authorization,
  };
  if (sessionToken) {
    headers['x-amz-security-token'] = String(sessionToken);
  }

  return {
    url,
    headers,
  };
}

async function writeMultipartStateMerged(stateFilePath, state) {
  const existing = await readJsonFile(stateFilePath);
  const base = existing && typeof existing === 'object' ? existing : {};
  const next = Object.assign({}, base, {
    uploadId: state.uploadId,
    key: state.key,
    partSize: state.partSize,
    totalParts: state.totalParts,
    completedParts: normalizeCompletedParts(state.completedParts),
  });
  await writeJsonFileAtomic(stateFilePath, next);
  return next;
}

async function runMultipartUpload(opts) {
  const startedAt = Date.now();
  const options = opts && typeof opts === 'object' ? opts : {};
  const r2Config = options.r2Config && typeof options.r2Config === 'object' ? options.r2Config : {};
  const key = String(options.key || '').trim();
  const filePathRaw = String(options.filePath || '').trim();
  const filePath = path.resolve(filePathRaw);
  const sizeBytesRaw = Number(options.sizeBytes);
  const sizeBytes = Number.isFinite(sizeBytesRaw) && sizeBytesRaw > 0
    ? Math.floor(sizeBytesRaw)
    : 0;
  const stateFilePathRaw = String(options.stateFilePath || '').trim();
  const stateFilePath = path.resolve(stateFilePathRaw);
  const webhookExtra = options.webhookExtra && typeof options.webhookExtra === 'object' && !Array.isArray(options.webhookExtra)
    ? options.webhookExtra
    : {};
  const abortOnFailure = options.abortOnFailure !== false;
  const deleteObjectAfterVerify = !!options.deleteObjectAfterVerify;
  const partSize = PART_SIZE_BYTES;
  const totalParts = Math.ceil(sizeBytes / partSize);

  if (!key) throw new Error('runMultipartUpload requires key');
  if (!filePathRaw) throw new Error('runMultipartUpload requires filePath');
  if (!stateFilePathRaw) throw new Error('runMultipartUpload requires stateFilePath');
  if (!sizeBytes) throw new Error('runMultipartUpload requires sizeBytes');

  const st = await fsp.stat(filePath);
  if (!st.isFile()) throw new Error('runMultipartUpload filePath is not a file');
  if (st.size !== sizeBytes) {
    throw new Error('runMultipartUpload sizeBytes mismatch expected=' + sizeBytes + ' actual=' + st.size);
  }

  let uploadId = null;
  let multipartFinalized = false;
  let verified = false;
  let pausedForRecordingMs = 0;
  let summary = null;
  let fatalError = null;
  let stateForCompletion = null;

  async function resolveRequestCredentials() {
    if (typeof r2Config.getCredentials === 'function') {
      const resolved = await r2Config.getCredentials();
      if (resolved && typeof resolved === 'object') {
        return {
          accessKeyId: resolved.accessKeyId,
          secretAccessKey: resolved.secretAccessKey,
          sessionToken: resolved.sessionToken || null,
        };
      }
    }
    return {
      accessKeyId: r2Config.accessKeyId,
      secretAccessKey: r2Config.secretAccessKey,
      sessionToken: null,
    };
  }

  async function signedFetch(method, query, body, extraHeaders) {
    const creds = await resolveRequestCredentials();
    const signed = signS3Request({
      method,
      key,
      query,
      accessKeyId: creds.accessKeyId,
      secretAccessKey: creds.secretAccessKey,
      sessionToken: creds.sessionToken,
      bucket: r2Config.bucket,
      endpoint: r2Config.endpoint,
      region: r2Config.region,
    });
    const headers = Object.assign({}, signed.headers, extraHeaders || {});
    return fetch(signed.url, {
      method,
      headers,
      body: body == null ? undefined : body,
    });
  }

  try {
    await fsp.mkdir(path.dirname(stateFilePath), { recursive: true });

    const existingState = await readJsonFile(stateFilePath);
    if (existingState && existingState.key === key && existingState.uploadId) {
      uploadId = String(existingState.uploadId);
      if (existingState.partSize !== partSize || existingState.totalParts !== totalParts) {
        throw new Error('existing multipart state does not match requested size/key layout');
      }
      stateForCompletion = buildStateFromParts(uploadId, key, partSize, totalParts, existingState.completedParts);
    } else if (existingState && existingState.key && existingState.key !== key) {
      throw new Error('existing state key mismatch for requested key');
    } else {
      const initiateContentType = contentTypeForKey(key);
      const createRes = await signedFetch('POST', { uploads: '' }, null, initiateContentType ? { 'content-type': initiateContentType } : undefined);
      if (!createRes.ok) {
        const detail = truncateDetail(await readResponseTextSafe(createRes));
        throw new Error('CreateMultipartUpload failed status=' + createRes.status + ' detail=' + detail);
      }
      const createBody = await readResponseTextSafe(createRes);
      const uploadIdMatch = createBody.match(/<UploadId>([^<]+)<\/UploadId>/);
      if (!uploadIdMatch) {
        throw new Error('CreateMultipartUpload response missing UploadId');
      }
      uploadId = uploadIdMatch[1];
      stateForCompletion = buildStateFromParts(uploadId, key, partSize, totalParts, []);
      const mergedState = await writeMultipartStateMerged(stateFilePath, stateForCompletion);
      stateForCompletion = buildStateFromParts(uploadId, key, partSize, totalParts, mergedState.completedParts);
    }

    const fileHandle = await fsp.open(filePath, 'r');
    try {
      for (let partNumber = 1; partNumber <= totalParts; partNumber += 1) {
        const alreadyDone = stateForCompletion.completedParts.some((part) => part.partNumber === partNumber);
        if (alreadyDone) continue;

        while (true) {
          if (typeof options.shouldAbort === 'function' && options.shouldAbort()) {
            throw makeAbortError();
          }
          if (!(typeof options.isRecording === 'function' && options.isRecording())) break;
          const waitStart = Date.now();
          await sleep(RECORDING_CHECK_INTERVAL_MS);
          pausedForRecordingMs += (Date.now() - waitStart);
        }

        const start = (partNumber - 1) * partSize;
        const endExclusive = Math.min(sizeBytes, start + partSize);
        const partLen = endExclusive - start;
        const partBytes = Buffer.alloc(partLen);
        let offset = 0;
        while (offset < partLen) {
          const readResult = await fileHandle.read(partBytes, offset, partLen - offset, start + offset);
          if (!readResult.bytesRead) {
            throw new Error('unexpected EOF while reading part ' + partNumber);
          }
          offset += readResult.bytesRead;
        }

        const putRes = await signedFetch(
          'PUT',
          { partNumber: String(partNumber), uploadId },
          partBytes,
          { 'content-length': String(partLen) },
        );
        if (!putRes.ok) {
          const detail = truncateDetail(await readResponseTextSafe(putRes));
          throw new Error('UploadPart failed part=' + partNumber + ' status=' + putRes.status + ' detail=' + detail);
        }
        const etag = putRes.headers.get('etag');
        if (!etag) {
          throw new Error('UploadPart missing ETag part=' + partNumber);
        }

        stateForCompletion.completedParts.push({ partNumber, etag });
        stateForCompletion = buildStateFromParts(uploadId, key, partSize, totalParts, stateForCompletion.completedParts);
        const mergedState = await writeMultipartStateMerged(stateFilePath, stateForCompletion);
        stateForCompletion = buildStateFromParts(uploadId, key, partSize, totalParts, mergedState.completedParts);

        if (typeof options.onProgress === 'function') {
          try {
            options.onProgress({
              partsCompleted: stateForCompletion.completedParts.length,
              totalParts,
              bytesUploaded: bytesUploadedForParts(stateForCompletion.completedParts, sizeBytes, partSize),
            });
          } catch (_) {
            // Progress reporting is best-effort only.
          }
        }
      }
    } finally {
      await fileHandle.close();
    }

    const completionState = await readJsonFile(stateFilePath);
    if (!completionState || completionState.key !== key || completionState.uploadId !== uploadId) {
      throw new Error('state file unavailable or mismatched before CompleteMultipartUpload');
    }
    const orderedParts = normalizeCompletedParts(completionState.completedParts);
    if (orderedParts.length !== totalParts) {
      throw new Error('cannot complete multipart upload: missing parts (' + orderedParts.length + '/' + totalParts + ')');
    }
    const completeXml = '<CompleteMultipartUpload>'
      + orderedParts.map((part) => (
        '<Part><PartNumber>' + part.partNumber + '</PartNumber><ETag>' + part.etag + '</ETag></Part>'
      )).join('')
      + '</CompleteMultipartUpload>';
    const completeRes = await signedFetch(
      'POST',
      { uploadId },
      Buffer.from(completeXml, 'utf8'),
      {
        'content-length': String(Buffer.byteLength(completeXml)),
        'content-type': 'application/xml; charset=utf-8',
      },
    );
    if (!completeRes.ok) {
      const detail = truncateDetail(await readResponseTextSafe(completeRes));
      throw new Error('CompleteMultipartUpload failed status=' + completeRes.status + ' detail=' + detail);
    }
    multipartFinalized = true;

    const headRes = await signedFetch('HEAD', {}, null);
    if (!headRes.ok) {
      throw new Error('HeadObject verification failed status=' + headRes.status);
    }
    const contentLengthHeader = headRes.headers.get('content-length');
    const contentLength = Number(contentLengthHeader);
    if (!Number.isFinite(contentLength) || contentLength !== sizeBytes) {
      throw new Error('HeadObject size mismatch expected=' + sizeBytes + ' got=' + String(contentLengthHeader));
    }
    verified = true;

    const payload = Object.assign({
      event: 'upload_confirmed',
      key,
      sizeBytes,
      confirmedAt: new Date().toISOString(),
    }, webhookExtra);
    console.log('[upload] upload_confirmed:', JSON.stringify(payload));
    if (options.webhookUrl && options.webhookOutbox && typeof options.webhookOutbox.post === 'function') {
      // Durable: a failed POST is kept in the outbox and retried (webhook-outbox.js).
      try {
        await options.webhookOutbox.post(payload, { url: String(options.webhookUrl) });
      } catch (e) {
        console.warn('[upload] upload_confirmed outbox error: ' + redact(e && (e.code || e.name)));
      }
    } else if (options.webhookUrl) {
      // No outbox (the r2_test op): one try, as before. Never log the response body
      // or the error message: either can carry the webhook URL and its key.
      try {
        const webhookRes = await fetch(String(options.webhookUrl), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (!webhookRes.ok) {
          await readResponseTextSafe(webhookRes);
          console.warn('[upload] upload_confirmed webhook failed status=' + webhookRes.status);
        }
      } catch (e) {
        console.warn('[upload] upload_confirmed webhook error: ' + redact(e && (e.cause && e.cause.code || e.code || e.name)));
      }
    } else {
      console.log('[upload] UPLOAD_CONFIRMED_WEBHOOK_URL not set - this is the exact hook point for the future Trigger.dev "master upload confirmed" task (see Clients/ES/app/15-camera-mac-mini-capture-handoff.md section 5.4)');
    }

    summary = {
      ok: true,
      key,
      sizeBytes,
      partsUploaded: orderedParts.length,
      elapsedMs: Date.now() - startedAt,
      pausedForRecordingMs,
    };
  } catch (e) {
    fatalError = e;
  } finally {
    if (verified && deleteObjectAfterVerify) {
      try {
        const deleteRes = await signedFetch('DELETE', {}, null);
        if (!deleteRes.ok) {
          const detail = truncateDetail(await readResponseTextSafe(deleteRes));
          throw new Error('DeleteObject cleanup failed status=' + deleteRes.status + ' detail=' + detail);
        }
        await removeFileIfExists(filePath);
        await removeFileIfExists(stateFilePath);
      } catch (cleanupErr) {
        fatalError = fatalError || cleanupErr;
      }
    } else if (uploadId && !multipartFinalized && abortOnFailure) {
      try {
        const abortRes = await signedFetch('DELETE', { uploadId }, null);
        if (!abortRes.ok) {
          const detail = truncateDetail(await readResponseTextSafe(abortRes));
          console.warn('[upload] AbortMultipartUpload failed status=' + abortRes.status + ' detail=' + detail);
        }
      } catch (abortErr) {
        console.warn('[upload] AbortMultipartUpload error:', abortErr && (abortErr.stack || abortErr.message || abortErr));
      }
    } else if (fatalError && multipartFinalized && abortOnFailure) {
      // Verify failed after completion: object may already exist and incur cost; best-effort delete.
      try {
        await signedFetch('DELETE', {}, null);
      } catch (_) {
        // Ignore cleanup failure; keep primary error.
      }
    }
  }

  if (fatalError) {
    if (isAbortError(fatalError)) throw fatalError;
    throw fatalError;
  }
  return summary;
}

async function runMultipartUploadTest(opts) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const r2Config = options.r2Config ? options.r2Config : {};
  const key = String(options.key || '').trim();
  const testId = options.testId ? options.testId : undefined;
  const sizeBytesRaw = Number(options.sizeBytes);
  const sizeBytes = Number.isFinite(sizeBytesRaw) && sizeBytesRaw > 0
    ? Math.floor(sizeBytesRaw)
    : DEFAULT_SIZE_BYTES;

  if (!key) throw new Error('runMultipartUploadTest requires key');

  const stateFilePath = path.resolve(String(options.stateFilePath || path.join(process.cwd(), '.r2-test-tmp', toSafeFileName(key) + '.state.json')));
  const tmpDir = path.dirname(stateFilePath);
  const dummyFilePath = path.join(tmpDir, toSafeFileName(key) + '.bin');
  await fsp.mkdir(tmpDir, { recursive: true });
  await ensureDummyFile(dummyFilePath, sizeBytes);

  return runMultipartUpload({
    r2Config,
    key,
    filePath: dummyFilePath,
    sizeBytes,
    stateFilePath,
    isRecording: options.isRecording,
    shouldAbort: options.shouldAbort,
    onProgress: options.onProgress,
    webhookUrl: options.webhookUrl,
    webhookExtra: { testId },
    abortOnFailure: true,
    deleteObjectAfterVerify: true,
  });
}

// A Mini set up with a setup code gets S3_BUCKET and S3_REGION but, before 2026-12-17,
// no S3_ENDPOINT, so it never uploaded (The Florence: 0 recordings). With an AWS bucket
// and no endpoint, the address is the region's own S3 address. R2 settings never get one.
function defaultAwsEndpoint(env) {
  if (!env || !env.S3_BUCKET || env.R2_ENDPOINT || env.R2_BUCKET) return '';
  const region = String(env.S3_REGION || 'us-east-1').trim();
  if (!/^[a-z]{2}(-[a-z]+)+-\d$/.test(region)) return '';
  return `https://s3.${region}.amazonaws.com`;
}

module.exports = {
  contentTypeForKey,
  defaultAwsEndpoint,
  signS3Request,
  runMultipartUpload,
  runMultipartUploadTest,
};
