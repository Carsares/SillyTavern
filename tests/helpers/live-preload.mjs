// Only instrument the real provider transport. Keep the application's redirect and abort policies.
import { registerHooks } from 'node:module';
registerHooks({
    resolve(specifier, context, next) {
        if (specifier === 'node-fetch' && context.parentURL?.endsWith('/src/conversation/providers/core/proxy.js')) {
            return { url: new URL('./live-fetch.mjs', import.meta.url).href, shortCircuit: true };
        }
        return next(specifier, context);
    },
});
