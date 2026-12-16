import type { AppDatabase } from "../../db/AppDatabase";
import type { WorkService } from "./WorkService";
import type { BotRegistry } from "./BotRegistry";
import type { BotReportImageService } from "./BotReportImageService";
import { LOCAL_USER_ID } from "../../../shared/bot-work";
import { botHistorySchema } from "../../../shared/bot-conversation";
import { BotConversationRepository } from "./BotConversationRepository";

/** Historical reads have no runner, dispatch, recovery or new-message side effects. */
export class HistoricalBotReader {
  constructor(private readonly db: AppDatabase, private readonly bots: BotRegistry,
    private readonly works: WorkService, private readonly images?: BotReportImageService) {}

  async history(request: unknown) {
    const input = botHistorySchema.parse(request);
    const bot = this.bots.getBot(input.botId);
    if (!bot || bot.userId !== LOCAL_USER_ID) throw new Error("Bot 不属于当前用户");
    if (input.teamId && !this.works.teams.foregroundTemplates(LOCAL_USER_ID, input.botId).some(team => team.templateId === input.teamId)) throw new Error("团队不存在或负责人已变化");
    if (input.teamId && input.inbox) throw new Error("团队历史不能读取个人收件箱");
    const history = new BotConversationRepository(this.db.connection).history(LOCAL_USER_ID, input, { reconcile: false });
    return this.images ? this.images.hydrateHistory(history) : history;
  }
}
