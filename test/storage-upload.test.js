'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { contentTypeForKey, defaultAwsEndpoint } = require('../storage-upload');

test('contentTypeForKey identifies inline-playable audio and video uploads', () => {
  assert.equal(contentTypeForKey('recordings/bench-1/audio/take-mic1.m4a'), 'audio/mp4');
  assert.equal(contentTypeForKey('recordings/bench-1/audio/take.aac'), 'audio/aac');
  assert.equal(contentTypeForKey('recordings/bench-1/audio/take.wav'), 'audio/wav');
  assert.equal(contentTypeForKey('recordings/bench-1/master/take.mov'), 'video/quicktime');
  assert.equal(contentTypeForKey('recordings/bench-1/master/take.MP4'), 'video/mp4');
  assert.equal(contentTypeForKey('recordings/bench-1/master/take.mkv'), 'video/x-matroska');
  assert.equal(contentTypeForKey('recordings/bench-1/notes.txt'), null);
});

test('defaultAwsEndpoint: an AWS bucket with no S3_ENDPOINT gets the region address (The Florence uploaded nothing, 2026-12-17)', () => {
  assert.equal(defaultAwsEndpoint({ S3_BUCKET: 'b', S3_REGION: 'us-east-1' }), 'https://s3.us-east-1.amazonaws.com');
  assert.equal(defaultAwsEndpoint({ S3_BUCKET: 'b', S3_REGION: 'eu-west-2' }), 'https://s3.eu-west-2.amazonaws.com');
  assert.equal(defaultAwsEndpoint({ S3_BUCKET: 'b' }), 'https://s3.us-east-1.amazonaws.com', 'no region = us-east-1');
  // never for R2, never without a bucket, never from a region that is not one
  assert.equal(defaultAwsEndpoint({ S3_BUCKET: 'b', R2_ENDPOINT: 'https://x.r2.cloudflarestorage.com' }), '');
  assert.equal(defaultAwsEndpoint({ R2_BUCKET: 'b', S3_BUCKET: 'b' }), '');
  assert.equal(defaultAwsEndpoint({ S3_REGION: 'us-east-1' }), '');
  assert.equal(defaultAwsEndpoint({ S3_BUCKET: 'b', S3_REGION: 'evil.com/x' }), '');
  assert.equal(defaultAwsEndpoint({}), '');
});
