console.log("トークン確認:", process.env.DISCORD_BOT_TOKEN ? "設定されています" : "未設定(undefined)です");
import { Client, GatewayIntentBits, ChannelType } from "discord.js";
import express from "express";
import Database from "better-sqlite3";
import crypto from "crypto";
import {
  REST,
  Routes,
  SlashCommandBuilder,
  MessageFlags,
  PermissionFlagsBits,
} from "discord.js";
import fs from "fs";

if (!fs.existsSync("/app/dist")) {
  fs.mkdirSync("/app/dist", { recursive: true });
}

const db = new Database(`/app/dist/disaster_bot.db`);

const commands = [
  new SlashCommandBuilder()
    .setName("disaster-config")
    .setDescription("防災通知のチャンネル設定やステータスを確認します")
    .addSubcommand((sub) =>
      sub
        .setName("set_channel")
        .setDescription(
          "このサーバー内の特定のチャンネル（スレッド）を通知先に初期登録します",
        )
        .addChannelOption((opt) =>
          opt
            .setName("channel")
            .setDescription("対象のチャンネルまたはスレッド")
            .setRequired(true),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("status")
        .setDescription(
          "現在のチャンネルおよびサーバー全体の通知設定状況を確認します",
        ),
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  new SlashCommandBuilder()
    .setName("disaster-set-trigger")
    .setDescription("コマンドを実行したチャンネルの通知条件を設定します")
    .addSubcommand((sub) =>
      sub
        .setName("earthquake")
        .setDescription("地震情報の通知条件を設定します")
        .addStringOption((opt) =>
          opt
            .setName("condition")
            .setDescription(
              "通知を実行する最低基準の震度（設定なし で通知無効）",
            )
            .setRequired(true)
            .addChoices(
              { name: "設定なし（通知オフ）", value: "none" },
              { name: "震度1以上", value: "1" },
              { name: "震度2以上", value: "2" },
              { name: "震度3以上", value: "3" },
              { name: "震度4以上", value: "4" },
              { name: "震度5弱以上", value: "5-" },
              { name: "震度5強以上", value: "5+" },
              { name: "震度6弱以上", value: "6-" },
              { name: "震度6強以上", value: "6+" },
              { name: "震度7", value: "7" },
            ),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("alert")
        .setDescription("気象警報・注意報の通知条件を設定します")
        .addStringOption((opt) =>
          opt
            .setName("condition")
            .setDescription("通知を実行する最低基準（設定なし で通知無効）")
            .setRequired(true)
            .addChoices(
              { name: "設定なし（通知オフ）", value: "none" },
              { name: "「注意報」以上", value: "注意報" },
              { name: "「警報」以上", value: "警報" },
              { name: "「特別警報」のみ", value: "特別警報" },
            ),
        ),
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  new SlashCommandBuilder()
    .setName("disaster-register")
    .setDescription("あなたの住んでいる地域の郵便番号（上5桁）を登録します"),
].map((command) => command.toJSON());

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
});
const app = express();
app.use(express.json());

db.prepare(
  `CREATE TABLE IF NOT EXISTS users (user_id TEXT, location_hash TEXT NOT NULL)`,
).run();
db.prepare(
  `
    CREATE TABLE IF NOT EXISTS channel_settings (
        channel_id TEXT,
        info_type TEXT,
        min_condition TEXT,
        PRIMARY KEY (channel_id, info_type)
    )
`,
).run();

const intensityValues = {
  1: 1,
  2: 2,
  3: 3,
  4: 4,
  "5-": 5,
  "5+": 5.5,
  "6-": 6,
  "6+": 6.5,
  7: 7,
};

app.post("/api/jma-trigger", async (req, res) => {
  const data = req.body;
  if (!data || !data.type) {
    console.warn("[警告] 不正なデータ、または空のペイロードを受信しました。");
    return res.status(400).json({ success: false, error: "Invalid payload" });
  }

  console.log("==========================================");
  console.log(`[Webhook受信確認]: ${new Date().toLocaleString()}`);
  console.log("------------------------------------------");
  console.log(JSON.stringify(data, null, 2));
  console.log("==========================================");
  const settings = db
    .prepare("SELECT * FROM channel_settings WHERE info_type = ?")
    .all(data.type);

  for (const setting of settings) {
    let shouldNotify = false;
    let targetUserIds = [];

    if (data.type === "earthquake") {
      const minIntRequired = intensityValues[setting.min_condition] || 4;
      const currentMaxInt = intensityValues[data.maxInt] || 0;

      if (currentMaxInt >= minIntRequired) {
        const users = db.prepare("SELECT user_id, location_hash FROM users").all();

        // 4固定ではなく、minIntRequiredを使用してフィルタリング
        const activeRegions = data.regions.filter(
          (r) => (intensityValues[r.maxInt] || 0) >= minIntRequired,
        );

        for (const user of users) {
          for (const region of activeRegions) {
            const testHash = crypto
              .createHash("sha256")
              .update(user.user_id + region.code)
              .digest("hex");
            if (user.location_hash === testHash) {
              if (!targetUserIds.includes(user.user_id)) {
                targetUserIds.push(user.user_id);
              }
            }
          }
        }

        if (targetUserIds.length > 0) shouldNotify = true;
      }
    }

    if (data.type === "alert") {
      const userCondition = setting.min_condition;

      const activeRegions = data.regions.filter((r) => {
        if (r.status.includes("竜巻注意情報")) return true;
        if (userCondition === "特別警報") {
          return r.status.includes("特別警報");
        }
        if (userCondition === "警報") {
          return r.status.includes("警報") || r.status.includes("特別警報");
        }
        
        // 注意報設定の場合
        return r.status.includes("注意報") || r.status.includes("警報") || r.status.includes("特別警報");
      });

      if (activeRegions.length > 0) {
        const users = db
          .prepare("SELECT user_id, location_hash FROM users")
          .all();

        for (const user of users) {
          for (const region of activeRegions) {
            const testHash = crypto
              .createHash("sha256")
              .update(user.user_id + region.code)
              .digest("hex");

            if (user.location_hash === testHash) {
              if (!targetUserIds.includes(user.user_id)) {
                targetUserIds.push(user.user_id);
              }
            }
          }
        }
        if (targetUserIds.length > 0) shouldNotify = true;
      }
    }

    if (shouldNotify) {
      try {
        const channel = await client.channels.fetch(setting.channel_id);
        if (channel) {
          const affectedAreaNames = data.regions
            .filter((r) => !r.hidden)
            .filter((r) => !r.maxInt || (intensityValues[r.maxInt] || 0) >= (intensityValues[setting.min_condition] || 1))
            .map((r) => r.name)
            .join("、");

          const embed = {
            title: `🚨 ${data.title}`,
            description: `対象地域にお住まいのメンバーがいます。十分注意してください。\n\n**観測された対象地域**: ${affectedAreaNames}\n\n\n-# \`/disaster-register\` から登録できます`,
            color: 0xff0000,
            timestamp: new Date(),
          };

          await channel.send({ embeds: [embed] });
        }
      } catch (err) {
        console.error(
          `チャンネル ${setting.channel_id} への送信に失敗:`,
          err.message,
        );
      }
    }
  }

  res.status(200).json({ success: true });
});

client.on("interactionCreate", async (interaction) => {
  if (interaction.isModalSubmit()) {
    if (interaction.customId === "postal_registration_modal") {
      const userId = interaction.user.id;
      const zip5 = interaction.fields.getTextInputValue("zip5_input").trim();

      if (!/^\d{5}$/.test(zip5)) {
        return interaction.reply({
          content:
            "❌ 5桁の半角数字で入力してください。郵便番号の下2桁は使用しません。",
          flags: [MessageFlags.Ephemeral],
        });
      }

      try {
        const mappingData = fs.readFileSync(
          "/app/dist/area_mapping.json",
          "utf8",
        );
        const areaMapping = JSON.parse(mappingData);
        const jmaCodes = areaMapping[zip5];

        if (!jmaCodes || jmaCodes.length === 0) {
          return interaction.reply({
            content:
              "❌ 入力された郵便番号に対応する気象庁の地域コードが見つかりませんでした。",
            flags: [MessageFlags.Ephemeral],
          });
        }

        db.prepare("DELETE FROM users WHERE user_id = ?").run(userId);

        const insertStmt = db.prepare(
          "INSERT INTO users (user_id, location_hash) VALUES (?, ?)",
        );
        for (const code of jmaCodes) {
          const hash = crypto
            .createHash("sha256")
            .update(userId + code)
            .digest("hex");
          insertStmt.run(userId, hash);
        }

        await interaction.reply({
          content: `✅ 郵便番号を登録しました。（${zip5}）ハッシュ化して登録しているため、誰にもあなたの住所は確認できないようになっています。`,
          flags: [MessageFlags.Ephemeral],
        });
      } catch (error) {
        console.error("郵便番号登録処理中にエラーが発生しました:", error);
        await interaction.reply({
          content: "❌ 登録処理中にエラーが発生したよ。",
          flags: [MessageFlags.Ephemeral],
        });
      }
    }
    return;
  }

  if (interaction.isChatInputCommand()) {
    const { commandName, options, channelId } = interaction;

    if (
      commandName === "disaster-config" &&
      options.getSubcommand() === "set_channel"
    ) {
      const targetChannel = options.getChannel("channel");
      db.prepare(
        `
        INSERT INTO channel_settings (channel_id, info_type, min_condition)
        VALUES (?, 'earthquake', '4')
        ON CONFLICT(channel_id, info_type) DO UPDATE SET min_condition='4'
      `,
      ).run(targetChannel.id);

      return interaction.reply({
        content: `<#${targetChannel.id}> （タイプ: ${targetChannel.type}）を防災通知チャンネルとして初期登録したよ！`,
        flags: [MessageFlags.Ephemeral],
      });
    }

    if (
      commandName === "disaster-config" &&
      options.getSubcommand() === "status"
    ) {
      const currentSetting = db
        .prepare("SELECT * FROM channel_settings WHERE channel_id = ?")
        .all(channelId);
      const allSettings = db.prepare("SELECT * FROM channel_settings").all();

      let response = `**■ このチャンネル（スレッド）の設定**\n`;
      if (currentSetting.length > 0) {
        response += currentSetting
          .map(
            (s) =>
              `・タイプ: ${s.info_type} (条件: 震度${s.min_condition}以上)`,
          )
          .join("\n");
      } else {
        response += `・通知設定はありません。\n`;
      }

      response += `\n**■ サーバー全体の通知先一覧**\n`;
      if (allSettings.length > 0) {
        response += allSettings
          .map(
            (s) =>
              `・<#${s.channel_id}> ➔ ${s.info_type} (${s.min_condition}以上)`,
          )
          .join("\n");
      } else {
        response += `・設定されたチャンネルはありません。`;
      }

      return interaction.reply({
        content: response,
        flags: [MessageFlags.Ephemeral],
      });
    }

    if (commandName === "disaster-set-trigger") {
      const type = options.getSubcommand();
      const condition = options.getString("condition");

      if (condition === "none") {
        db.prepare(
          `
              DELETE FROM channel_settings
              WHERE channel_id = ? AND info_type = ?
            `,
        ).run(channelId, type);

        const typeName = type === "earthquake" ? "地震情報" : "気象情報";
        return interaction.reply({
          content: `このチャンネルの「${typeName}」の通知を【オフ】にしたよ！`,
          flags: [MessageFlags.Ephemeral],
        });
      }
      else {
        db.prepare(
          `
              INSERT INTO channel_settings (channel_id, info_type, min_condition)
              VALUES (?, ?, ?)
              ON CONFLICT(channel_id, info_type) DO UPDATE SET min_condition = ?
            `,
        ).run(channelId, type, condition, condition);
        const typeName = type === "earthquake" ? "地震情報" : "気象情報";
        const conditionName =
          type === "earthquake"
            ? `震度 ${condition} 以上`
            : `「${condition}」以上`;

        return interaction.reply({
          content: `このチャンネルの「${typeName}」の通知条件を【${conditionName}】に更新したよ！`,
          flags: [MessageFlags.Ephemeral],
        });
      }
    }

    if (commandName === "disaster-register") {
      const modal = {
        title: "お住まいの地域の登録",
        custom_id: "postal_registration_modal",
        components: [
          {
            type: 1,
            components: [
              {
                type: 4,
                custom_id: "zip5_input",
                label: "郵便番号の上5桁（下2桁は入力不要）",
                style: 1,
                min_length: 5,
                max_length: 5,
                placeholder: "例: 84008",
                required: true,
              },
            ],
          },
        ],
      };
      await interaction.showModal(modal);
    }
  }
});

async function deployCommands() {
  const rest = new REST({ version: "10" }).setToken(
    process.env.DISCORD_BOT_TOKEN,
  );

  try {
    console.log("スラッシュコマンド（Application Commands）を再登録中...");

    await rest.put(Routes.applicationCommands(client.user.id), {
      body: commands,
    });

    console.log("グローバルスラッシュコマンドの登録に成功したよ！");
  } catch (error) {
    console.error("コマンドのデプロイ中にエラーが発生したよ:", error);
  }
}

client.once("clientReady", async () => {
  console.log(`Botが ${client.user.tag} としてログインしました！`);
  await deployCommands();
});

app.listen(3000, () => console.log("Bot internal API listening on port 3000"));
client.login(process.env.DISCORD_BOT_TOKEN);
