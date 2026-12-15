// What agent.config.json looks like before anyone fills it in. The admin page
// hands it out with the hospital's key; the same content ships in the agent
// package as agent/package/agent.example.json (a test keeps them equal).
//
// Both sources are shown so that switching means changing "source" only. The
// agent ignores the half not in use and refuses a sample value in the other.
export const AGENT_CONFIG_TEMPLATE = {
  serverUrl: 'https://kk-lrms.bmscloud.in.th',
  apiKey: 'kklrms_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
  intervalMinutes: 5,
  source: 'gateway',
  gateway: {
    url: 'http://127.0.0.1:45011',
    token: 'ใส่ gateway token ของเครื่องนี้',
    marketplaceToken: null,
  },
  database: {
    type: 'mysql',
    host: '192.168.1.10',
    port: 3306,
    user: 'nnlrms_agent',
    password: 'ใส่รหัสผ่านของบัญชีอ่านอย่างเดียว',
    database: 'hos',
    ssl: false,
    maxConnections: 2,
    queryTimeoutSeconds: 60,
  },
};
