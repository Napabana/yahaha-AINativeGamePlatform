function required(env, name) {
  const value = env[name];
  if (!value?.trim()) throw new Error(`Missing ${name}`);
  return value;
}

function httpOrigin(env, name) {
  const value = required(env, name);
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.origin !== value) {
    throw new Error(`Invalid ${name}`);
  }
  return value;
}

export function loadConfig(env = process.env) {
  const appOrigin = httpOrigin(env, 'APP_ORIGIN');
  const runtimeOrigin = httpOrigin(env, 'RUNTIME_ORIGIN');
  const appURL = new URL(appOrigin);
  const runtimeURL = new URL(runtimeOrigin);
  const loopback = ['localhost', '127.0.0.1', '[::1]'];
  if ([appURL, runtimeURL].some((url) => url.protocol === 'http:' && !loopback.includes(url.hostname))) {
    throw new Error('HTTP web origins require loopback hostnames');
  }
  if (appURL.hostname.replace(/\.$/, '') === runtimeURL.hostname.replace(/\.$/, '')) {
    throw new Error('App and runtime require distinct hostnames');
  }
  const modelDigest = (env.MODEL_DIGEST ?? '').replace(/^sha256:/, '');
  if (env.MODEL_DIGEST && !/^[a-f0-9]{64}$/.test(modelDigest)) throw new Error('Invalid MODEL_DIGEST');
  const manifestKey = required(env, 'MANIFEST_HMAC_KEY');
  if (!/^[a-f0-9]{64}$/.test(manifestKey)) throw new Error('Invalid MANIFEST_HMAC_KEY');
  return {
    appOrigin,
    runtimeOrigin,
    sqlitePath: required(env, 'SQLITE_PATH'),
    storage: {
      endpoint: httpOrigin(env, 'S3_ENDPOINT'),
      bucket: required(env, 'S3_BUCKET'),
      region: required(env, 'S3_REGION'),
      accessKeyId: required(env, 'S3_ACCESS_KEY_ID'),
      secretAccessKey: required(env, 'S3_SECRET_ACCESS_KEY'),
    },
    model: {
      endpoint: httpOrigin(env, 'OLLAMA_URL'),
      tag: required(env, 'MODEL_TAG'),
      digest: modelDigest,
    },
    manifestKeyId: required(env, 'MANIFEST_KEY_ID'),
    manifestKey,
  };
}
