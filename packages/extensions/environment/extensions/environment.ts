import type { ExtensionAPI } from '@slopq/cli';

export default function register(api: ExtensionAPI) {
  api.on('buildSystemPrompt', ({ cwd }) => {
    const now = new Date();
    const year = String(now.getFullYear()).padStart(4, '0');
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');
    return {
      environment: `<environment>\ncwd: ${cwd}\nos: ${process.platform} (${process.arch})\ndate: ${year}-${month}-${day}\n</environment>`,
    };
  });
}
