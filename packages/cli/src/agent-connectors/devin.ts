import { registerDevinProvider } from '@broject/devin';
import { makeDevinConnector, registerAgentConnector } from './core.ts';
registerDevinProvider();
registerAgentConnector('devin', makeDevinConnector, {}, { builtin: true });
