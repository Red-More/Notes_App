import { useState, useSyncExternalStore } from 'react'
import {
  START_TAB_OPTIONS,
  TIME_CLEAR_STYLE_OPTIONS,
  TODO_DATE_STRATEGY_OPTIONS,
  getAppPrefs,
  setAppPrefs,
  subscribeAppPrefs,
} from '../../appPrefs'
import { IconClock, IconNote, IconTodo } from '../../components/Icons'
import ChipRow from '../../components/ChipRow'
import { SettingsExpandableRow, SettingsGroup, SaveStatus } from './SettingsPrimitives'
import { useSettingSave } from './useSettingSave'

/** Only one row is expanded at a time, so the section never becomes a wall. */
type OpenRow = 'attribution' | 'clear' | 'start' | null

export default function GeneralSection() {
  const prefs = useSyncExternalStore(subscribeAppPrefs, getAppPrefs, getAppPrefs)
  const [open, setOpen] = useState<OpenRow>(null)
  const save = useSettingSave()

  const toggle = (row: Exclude<OpenRow, null>) => setOpen((value) => (value === row ? null : row))

  const current = START_TAB_OPTIONS.find((option) => option.key === prefs.startTab)
  const label = current?.label ?? '笔记'
  const attribution = TODO_DATE_STRATEGY_OPTIONS.find(
    (option) => option.key === prefs.todoDateStrategy,
  )
  const clearStyle = TIME_CLEAR_STYLE_OPTIONS.find(
    (option) => option.key === prefs.timeClearStyle,
  )

  return (
    <SettingsGroup id="settings-general" title="通用" hint="启动行为与应用默认设置">
      <SettingsExpandableRow
        icon={<IconNote size={20} />}
        title="启动页"
        subtitle="打开应用时默认进入的页面"
        value={label}
        status={<SaveStatus state={save.state} error={save.error} />}
        open={open === 'start'}
        onToggle={() => toggle('start')}
      >
        <ChipRow
          items={START_TAB_OPTIONS}
          value={prefs.startTab}
          onChange={(startTab) =>
            void save.run(() => {
              setAppPrefs({ startTab })
            })
          }
        />
        <p className="settings-detail-note">
          切换后立即生效，下次启动仍保持该页面。
        </p>
      </SettingsExpandableRow>

      <SettingsExpandableRow
        icon={<IconTodo size={20} />}
        title="待办归属日期"
        subtitle="新建待办默认写进哪一天的文件"
        value={attribution?.label ?? '自动'}
        open={open === 'attribution'}
        onToggle={() => toggle('attribution')}
      >
        <ChipRow
          items={TODO_DATE_STRATEGY_OPTIONS}
          value={prefs.todoDateStrategy}
          onChange={(todoDateStrategy) =>
            void save.run(() => {
              setAppPrefs({ todoDateStrategy })
            })
          }
        />
        <p className="settings-detail-note">
          优先级：手动选定的归属日期 &gt; 策略。默认「自动」按 截止 &gt; 提醒 &gt;
          创建 依次取值；截止与提醒互不绑定，也不互相触发通知。改动截止或提醒时间会把这条待办移到对应日期的文件，
          改标题、勾选完成、调重复都不移动；没有截止和提醒的纯任务落在创建当天。
        </p>
      </SettingsExpandableRow>

      <SettingsExpandableRow
        icon={<IconClock size={20} />}
        title="时间清除方式"
        subtitle="已设置的提醒 / 截止时间怎么清空"
        value={clearStyle?.label ?? '右侧图标'}
        open={open === 'clear'}
        onToggle={() => toggle('clear')}
      >
        <ChipRow
          items={TIME_CLEAR_STYLE_OPTIONS}
          value={prefs.timeClearStyle}
          onChange={(timeClearStyle) =>
            void save.run(() => {
              setAppPrefs({ timeClearStyle })
            })
          }
        />
        <p className="settings-detail-note">
          仅在已设置时间时出现清除入口，未设置时待办卡片保持原样。清除提醒会一并取消
          重复；也可以在时间滚轮里点「清除」。
        </p>
      </SettingsExpandableRow>
    </SettingsGroup>
  )
}
