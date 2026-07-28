import { XMLParser } from "fast-xml-parser";

// 監視する気象庁フィードのリスト
const FEED_URLS = [
  "https://www.data.jma.go.jp/developer/xml/feed/eqvol.xml", // 地震・火山
  "https://www.data.jma.go.jp/developer/xml/feed/extra.xml", // 気象警報・注意報など
];

const BOT_API_URL = "http://discord-bot:3000/api/jma-trigger";
const parser = new XMLParser({ ignoreAttributes: false });
const processedIds = new Set();
let isInitialRotation = true;

// メイン関数：すべてのフィードを巡回
async function monitorJMA() {
  for (const url of FEED_URLS) {
    try {
      const response = await fetch(url);
      const xmlText = await response.text();
      const jsonObj = parser.parse(xmlText);

      const entries = Array.isArray(jsonObj.feed.entry)
        ? jsonObj.feed.entry
        : [jsonObj.feed.entry];

      for (const entry of entries) {
        if (!entry) continue;

        // 重複処理防止
        if (processedIds.has(entry.id)) continue;

        // 関心のある電文タイトルかチェック
        await parseAndSendDetail(entry.id, entry.title);
        processedIds.add(entry.id);
      }
    } catch (error) {
      console.error(`フィード巡回エラー (${url}):`, error.message);
    }
  }
}

async function parseAndSendDetail(detailUrl, title) {
  const ignoreKeywords = [
    "定時",
    "定常",
    "解説情報",
    "長周期地震動",
    "気象情報",
    "熱中症警戒アラート",
  ];
  if (ignoreKeywords.some((keyword) => title.includes(keyword))) {
    return;
  }
  try {
    const response = await fetch(detailUrl);
    const xmlText = await response.text();
    const detailObj = parser.parse(xmlText);

    let rawRegions = [];
    let overallMaxInt = undefined;

    // タイトルに応じて、どの解析ロジックに投げるかを完全に分類するよ
    if (title.includes("震源") || title.includes("震度")) {
      const result = extractEarthquakeRegions(detailObj);
      rawRegions = result.regions;
      overallMaxInt = result.maxInt;
    } else if (
      title.includes("特別警報") ||
      title.includes("警報") ||
      title.includes("注意報") ||
      title.includes("竜巻注意情報")
    ) {
      rawRegions = extractWeatherWarningRegions(detailObj);
    } else if (title.includes("アラート")) {
      // ★ 熱中症警戒アラートの構造を丸裸にするためのデバッグログだよ
      console.log(`========================================`);
      console.log(`[アラート検知]: ${title}`);
      console.log(
        `オブジェクト構造:`,
        JSON.stringify(detailObj.Report?.Body || detailObj, null, 2),
      );
      console.log(`========================================`);
      return; // 構造がわかるまでは一旦ここで安全に止める
    } else {
      console.log(`========================================`);
      console.log(`[★ 未知のタイトルを検知しました！]`);
      console.log(`タイトル: ${title}`);
      console.log(`URL: ${detailUrl}`);
      console.log(`========================================`);
      return;
    }

    // 抽出された地域が空なら、注意報のみだったか対象外なのでスルー
    if (rawRegions.length === 0) {
      return;
    }

    // 3桁、4桁、7桁の地域コードのみにフィルター
    const filteredRegions = rawRegions.filter((region) => {
      const codeStr = String(region.code || "");
      return /^(\d{3}|\d{4}|\d{7})$/.test(codeStr);
    });

    if (filteredRegions.length === 0) {
      return;
    }

    const payload = {
      type: title.includes("地震") ? "earthquake" : "alert", // Bot側に合わせて 'alert' に統一
      title: title,
      regions: filteredRegions,
      status: "発表",
      maxInt: overallMaxInt
    };

    // ★ 初回起動時の巡回データは、Botへ送信せずコンソール出力のみにする
    if (isInitialRotation) {
      console.log(
        `[起動時スキップ] 過去のデータのためBot送信を見送りました: ${title}`,
      );
      return;
    }

    await sendToBot(payload);
  } catch (error) {
    // 【未知の構造によるエラー】パースエラーなどはここに落ちるので、オブジェクトをダンプする
    console.error(
      `[解析エラー] 詳細XMLの解析に失敗しました (${title}):`,
      error.message,
    );
    console.error("エラーが発生したXMLURL:", detailUrl);
  }
}

// 3. 気象警報XMLから「警報」「特別警報」だけを抽出する関数
function extractWeatherWarningRegions(detailObj) {
  const regions = [];

  // 気象庁の気象警報・注意報XMLの標準的な構造（Report.Body.Warning）
  const items = detailObj.Report?.Body?.Warning;

  // もし構造が想定と違っていたら未知の情報としてログを出す
  if (!items) {
    console.warn(
      "[未知のXML構造] Warning項目が見つかりませんでした。詳細をダンプします:",
      JSON.stringify(detailObj?.Report?.Body),
    );
    return regions;
  }

  const itemList = Array.isArray(items) ? items : [items];
  for (const item of itemList) {
    const kinds = item.Kind;
    if (!kinds) continue;

    const kindList = Array.isArray(kinds) ? kinds : [kinds];
    for (const kind of kindList) {
      const statusName = kind.Name || ""; // 例:「大雨警報」「洪水注意報」「大雨特別警報」

      // 【ここがポイント】「警報」または「特別警報」が含まれる場合のみ抽出（注意報はスルー）
      if (
        statusName.includes("注意報") ||
        statusName.includes("警報") ||
        statusName.includes("特別警報")
      ) {
        const areas = kind.Property?.Area;
        if (!areas) continue;

        const areaList = Array.isArray(areas) ? areas : [areas];
        for (const area of areaList) {
          regions.push({
            code: area.Code, // 7桁の市町村コードなど
            name: area.Name,
            status: statusName, // Bot側でそのまま表示に使える
          });
        }
      } else {
        // ★ ここを追加！ 3つ以外のラベルが来たらコンソールに表示して身元を暴く
        console.log(
          `[その他のラベルを検知]: ${statusName} (地域: ${kind.Property?.Area?.Name || "不明"})`,
        );
      }
    }
  }
  return regions;
}

// 引数は URL ではなく、パース済みのオブジェクト（detailObj）を受け取るよ
function extractEarthquakeRegions(detailObj) {
  // 1. 戻り値となる配列を最初にちゃんと定義する（スコープを作る）
  const regions = [];

  // 震度を数値に換算するためのマッピング（関数内に定義しておくよ）
  const intensityMap = {
    1: 1,
    2: 2,
    3: 3,
    4: 4,
    "5-": 5,
    "5+": 6,
    "6-": 7,
    "6+": 8,
    7: 9,
  };

  try {
    // 気象庁XMLの構造から最大震度（MaxInt）を取得
    const maxIntStr = detailObj.Report?.Body?.Intensity?.Observation?.MaxInt;

    if (!maxIntStr) {
      console.log("震度情報が含まれていないか、解析をスキップしました。");
      return regions; // 空の配列を返す
    }

    const maxIntNum = intensityMap[maxIntStr] || 0;
    console.log(`この地震の最大震度: ${maxIntStr} (数値換算: ${maxIntNum})`);

    if (maxIntNum >= 1) {
        const prefs = detailObj.Report?.Body?.Intensity?.Observation?.Pref;
        if (!prefs) return { maxInt: maxIntStr, regions };

        const prefList = Array.isArray(prefs) ? prefs : [prefs];

        for (const pref of prefList) {
          if (!pref.Area) continue;
          const areas = Array.isArray(pref.Area) ? pref.Area : [pref.Area];

          for (const area of areas) {
            const areaMaxIntStr = area.MaxInt;
            const areaMaxIntNum = intensityMap[areaMaxIntStr] || 0;

            // 対象地域も震度1以上で抽出
            if (areaMaxIntNum >= 1) {
              regions.push({
                code: area.Code,
                name: area.Name,
                status: `震度${areaMaxIntStr}`,
                maxInt: areaMaxIntStr // Bot側の判定用にプロパティを追加
              });
            }
          }
        }
      }
      return { maxInt: maxIntStr, regions };
    } catch (error) {
      console.error("詳細XML解析エラー:", error.message);
      return { maxInt: null, regions: [] };
    }

  return regions;
}
// BotへのPOST送信（共通化）
async function sendToBot(payload) {
  try {
    const response = await fetch(BOT_API_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    if (response.ok) {
      console.log(
        ` -> Botへの一括通知完了（対象地域数: ${payload.regions.length}）`,
      );
    } else {
      console.error(` -> Botがエラーを返しました: ${response.status}`);
    }
  } catch (error) {
    console.error(" -> Botコンテナへの送信に失敗しました:", error.message);
  }
}

// 60秒ごとにチェック（気象警報も含むため少し頻度を上げる）
console.log("気象庁総合監視モニターが起動しました（60秒周期）");

// 最初の巡回（過去データのスキャン）を実行
await monitorJMA();
isInitialRotation = false; // ★ 初回の巡回が終わったのでフラグをオフにする

// その後は60秒ごとに繰り返し実行する
setInterval(monitorJMA, 60000);
