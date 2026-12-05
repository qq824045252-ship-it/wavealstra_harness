/**
 * W2-A：划词浮条的选区校验、胶囊定位、动作路由与待办标题生成。
 */
import {
  PILL_GAP, PILL_HEIGHT, SELECTION_MAX, SELECTION_MIN,
  cleanSelection, isActionableSelection, placePill, planActions, todoFromSelection,
} from "../src/renderer/src/lib/selectionActions";

let passed = 0;
const check = (label: string, condition: boolean): void => {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1; console.log(`  ✓ ${label}`);
};

check("恰好 4 字可操作", isActionableSelection("四个字符"));
check("3 字不出浮条", !isActionableSelection("三个字"));
check("纯空白不出浮条", !isActionableSelection("   \n  "));
check("2000 字可操作", isActionableSelection("字".repeat(SELECTION_MAX)));
check("2001 字不出浮条", !isActionableSelection("字".repeat(SELECTION_MAX + 1)));
check("首尾空白不算长度", isActionableSelection(`  ${"字".repeat(SELECTION_MIN)}  `));
check("规范化折叠空白并截断", cleanSelection(`  第一行\n\n  第二行  `) === "第一行 第二行");

const viewport = { width: 1_200, height: 800 };
const centered = placePill({ top: 400, left: 500, width: 200 }, viewport, 168);
check("胶囊居中于选区上方", centered.left === 500 + 100 - 84 && centered.top === 400 - PILL_HEIGHT - PILL_GAP);
const nearTop = placePill({ top: 10, left: 500, width: 100 }, viewport, 168);
check("顶部空间不足时翻到下方", nearTop.top === 10 + PILL_GAP);
const nearLeft = placePill({ top: 400, left: 0, width: 40 }, viewport, 168);
check("左边不越界", nearLeft.left === 8);
const nearRight = placePill({ top: 400, left: 1_190, width: 10 }, viewport, 168);
check("右边不越界", nearRight.left === viewport.width - 168 - 8);

check("合格选区给出三个动作", planActions("这段话值得转成待办").map(item => item.id).join(",") === "todo,task,memory");
check("不合格选区不给动作", planActions("短").length === 0);
const todoAction = planActions("这段话值得转成待办")[0]!;
check("转待办走 dotsTodo.create 且立即生效", todoAction.channel === "dotsTodo.create" && todoAction.immediate);
check("派任务只预填草稿、不自动发送", planActions("x1234")[1]!.channel === "fillComposer" && !planActions("x1234")[1]!.immediate);
check("记入记忆走 memory.create", planActions("x1234")[2]!.channel === "memory.create");

const todo = todoFromSelection("先确认合同条款。然后再盖章。需要法务复核");
check("待办标题取首句", todo.title === "先确认合同条款");
check("待办正文保留完整选区", todo.body === "先确认合同条款。然后再盖章。需要法务复核");
const longTodo = todoFromSelection("字".repeat(200));
check("标题截断到 60 字", longTodo.title.length === 60);

console.log(`\nwave2-selection: ${passed} checks PASS`);
