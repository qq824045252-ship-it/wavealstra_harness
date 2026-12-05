import assert from "node:assert/strict";
import { readDotsWorkerOutcome } from "../src/main/dots/DotsWorkerOutcome";

// The host no longer turns free-form reporting into a machine-enforced acceptance
// contract: prose that mentions remaining work or skipped tests is delivered verbatim
// instead of being held back for missing items or an "unfinished" admission.
const prose = "已修复全部 3 个问题，剩余优化后续可补；极端用例暂未跑测试。";
assert.equal(readDotsWorkerOutcome(prose), undefined, "prose is not parsed into a completion contract");
assert.equal(readDotsWorkerOutcome(prose) ?? prose, prose, "prose is delivered verbatim");

const receipt = '{"dotsState":"complete","result":"已修复 3 个问题","delivery":{"text":"已修复 3 个问题"}}';
assert.equal(readDotsWorkerOutcome(receipt)?.dotsState, "complete");
console.log("dots-completion-test PASS (prose delivered verbatim; no regex completion gate)");
