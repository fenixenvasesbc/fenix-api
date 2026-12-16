import { Module } from '@nestjs/common';
import { LeadsModule } from '../leads/leads.module';
import { OutboundModule } from '../outbound/outbound.module';
import { MessageMediaModule } from '../message-media/message-media.module';
import { YcloudModule } from '../ycloud/ycloud.module';
import { DesignRequestCategoriesModule } from '../design-request-categories/design-request-categories.module';
import { DesignBoardController } from './design-board.controller';
import { DesignBoardService } from './design-board.service';

@Module({
  imports: [
    LeadsModule,
    OutboundModule,
    DesignRequestCategoriesModule,
    MessageMediaModule,
    YcloudModule,
  ],
  controllers: [DesignBoardController],
  providers: [DesignBoardService],
  exports: [DesignBoardService],
})
export class DesignBoardModule {}
