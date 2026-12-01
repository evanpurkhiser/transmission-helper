import {Transmission} from '@ctrl/transmission';
import {setDefaultOpenAIKey} from '@openai/agents';
import {init} from '@sentry/node';
import {TelegramBot} from 'typescript-telegram-bot-api';

import {readdir} from 'node:fs/promises';

import {createAgent} from './agent';
import {createConfig, type Config} from './config';
import {getCompleteWantedFiles, organizeFiles, unrarFile} from './files';
import {makeFormatHelper} from './telegram';

async function main() {
  const config = await createConfig(process.env);

  init({dsn: config.sentryDsn});
  setDefaultOpenAIKey(config.openaiApiKey);

  const client = new Transmission({
    baseUrl: config.transmission.baseUrl,
    username: config.transmission.username,
    password: config.transmission.password,
  });

  const chat = new TelegramBot({botToken: config.telegram.token});

  await handleTorrentCompletion(config, client, chat);
}

async function handleTorrentCompletion(
  config: Config,
  client: Transmission,
  chat: TelegramBot,
) {
  const torrent = await client.getTorrent(config.torrentHash);

  const helper = makeFormatHelper(torrent.name, config.categories);

  const message = await chat.sendMessage({
    text: helper.formatTorrentFinished(),
    chat_id: config.telegram.chatId,
    parse_mode: 'MarkdownV2',
  });

  async function replaceMessage(text: string) {
    await chat.deleteMessage({
      chat_id: config.telegram.chatId,
      message_id: message.message_id,
    });
    return chat.sendMessage({
      chat_id: config.telegram.chatId,
      parse_mode: 'MarkdownV2',
      text,
    });
  }

  const fileNames = getCompleteWantedFiles(torrent.raw.files, torrent.raw.fileStats);

  if (fileNames.length === 0) {
    await replaceMessage(helper.formatNoCompleteFiles());
    return;
  }

  function getCategoryPath(categoryId: string) {
    const category = config.categories.find(category => category.id === categoryId);

    if (!category) {
      throw new Error(`Unknown organization category: ${categoryId}`);
    }

    return category.path;
  }

  async function listCategoryTitles({category}: {category: string}) {
    try {
      return await readdir(getCategoryPath(category));
    } catch (error) {
      const fsError = error as NodeJS.ErrnoException;

      if (fsError.code === 'ENOENT') {
        return [];
      }

      throw error;
    }
  }

  async function checkCategoryTitleExists({
    category,
    name,
  }: {
    category: string;
    name: string;
  }) {
    const titles = await listCategoryTitles({category});
    return titles.find(title => title.toLowerCase() === name.toLowerCase()) ?? null;
  }

  const agent = createAgent({
    categories: config.categories,
    listCategoryTitles,
    checkCategoryTitleExists,
    unrarFile: ({rarFilePath}) => unrarFile(torrent.savePath, rarFilePath),
  });

  const classification = await agent.classifyTorrent({
    name: torrent.name,
    fileNames,
  });

  const organized = await organizeFiles(
    torrent.savePath,
    fileNames,
    classification.files,
    config,
  );

  const {moved, linked, exists, errors} = organized;

  // Only move torrents if we successfully organize the torrent
  const moveCompleteDir =
    moved.length + linked.length > 0 && errors.length === 0 && exists.length === 0
      ? config.moveCompleteDir
      : undefined;

  if (moveCompleteDir) {
    await client.moveTorrent(config.torrentHash, moveCompleteDir);
  }

  const telegramMessage = helper.formatTorrentResults({
    classification,
    organized,
    torrentMoved: Boolean(moveCompleteDir),
  });

  await replaceMessage(telegramMessage);
}

main();
