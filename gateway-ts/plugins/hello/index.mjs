/**
 * Example plugin. Drop a directory like this into the plugins folder and the
 * gateway picks it up without a restart.
 */
export function register(api) {
  api.registerTool({
    name: "hello_echo",
    description: "回显给定内容，用于验证插件工具链路是否打通。",
    parameters: {
      type: "object",
      properties: {
        text: { type: "string", description: "要回显的内容" },
      },
      required: ["text"],
    },
    tiers: ["owner", "authorized"],
    available: true,
    async handler(args) {
      return { echo: String(args.text ?? ""), plugin: "hello" };
    },
  });
  api.logger.info("hello plugin registered");
}

export function unregister() {
  // Release any resources the plugin holds here.
}
