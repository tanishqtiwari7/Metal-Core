const { createMetal } = require("./framework");

const state = {
  options: {
    upstreams: [],
  },
  instance: null,
};

function mergeOptions(current, next) {
  return {
    ...current,
    ...next,
    cache: {
      ...(current.cache || {}),
      ...(next.cache || {}),
    },
    sticky: {
      ...(current.sticky || {}),
      ...(next.sticky || {}),
    },
    health: {
      ...(current.health || {}),
      ...(next.health || {}),
    },
    admin: {
      ...(current.admin || {}),
      ...(next.admin || {}),
    },
    retry: {
      ...(current.retry || {}),
      ...(next.retry || {}),
    },
    rateLimit: {
      ...(current.rateLimit || {}),
      ...(next.rateLimit || {}),
    },
    waf: {
      ...(current.waf || {}),
      ...(next.waf || {}),
    },
  };
}

function useMetal(options = {}) {
  state.options = mergeOptions(state.options, options);
  return module.exports;
}

function upstreams(list) {
  state.options = mergeOptions(state.options, { upstreams: list });
  return module.exports;
}

function balance(strategy) {
  state.options = mergeOptions(state.options, { strategy });
  return module.exports;
}

function cache(options = {}) {
  state.options = mergeOptions(state.options, { cache: options });
  return module.exports;
}

function sticky(options = {}) {
  state.options = mergeOptions(state.options, { sticky: options });
  return module.exports;
}

function health(options = {}) {
  state.options = mergeOptions(state.options, { health: options });
  return module.exports;
}

function retry(options = {}) {
  state.options = mergeOptions(state.options, { retry: options });
  return module.exports;
}

function rateLimit(options = {}) {
  state.options = mergeOptions(state.options, { rateLimit: options });
  return module.exports;
}

function waf(options = {}) {
  state.options = mergeOptions(state.options, { waf: options });
  return module.exports;
}

async function start(port) {
  if (!state.options.upstreams || !state.options.upstreams.length) {
    throw new Error(
      "Use upstreams([...]) or useMetal({ upstreams: [...] }) before start().",
    );
  }

  if (state.instance) {
    return state.instance;
  }

  const options = {
    ...state.options,
    ...(port ? { port } : {}),
  };

  const instance = createMetal(options);
  await instance.listen(options.port);
  state.instance = instance;
  return instance;
}

async function stop() {
  if (!state.instance) {
    return;
  }
  await state.instance.close();
  state.instance = null;
}

function getInstance() {
  return state.instance;
}

async function startMetal(options = {}) {
  const instance = createMetal(options);
  await instance.listen(options.port);
  return instance;
}

module.exports = {
  createMetal,
  startMetal,
  useMetal,
  upstreams,
  balance,
  cache,
  sticky,
  health,
  retry,
  rateLimit,
  waf,
  start,
  stop,
  getInstance,
};
