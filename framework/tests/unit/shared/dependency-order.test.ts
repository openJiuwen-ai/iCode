// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { dependencyOrder } from '../../../shared/plugin-validation/dependency-order.js'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'

interface Entry { id: string; needs: string[] }
const order = (entries: Entry[]) => dependencyOrder(entries, entry => entry.id, entry => entry.needs).map(entry => entry.id)

caseTest('dependency order starts providers first and rejects a cycle with its path', { category: 'unit', reason: 'Isolated graph ordering: an inventory whose order changes between machines must still start providers first, and a cyclic pair must fail instead of silently picking an order.' }, () => {
  checkpoint.deepEqual(order([
    { id: 'consumer', needs: ['provider'] },
    { id: 'provider', needs: [] },
    { id: 'grandchild', needs: ['consumer'] },
  ]), ['provider', 'consumer', 'grandchild'], 'declared order does not decide startup order')
  checkpoint.deepEqual(order([
    { id: 'b', needs: [] },
    { id: 'a', needs: ['b'] },
  ].reverse()), ['b', 'a'], 'declaration order does not decide startup order')
  checkpoint.throws(() => order([
    { id: 'a', needs: ['b'] },
    { id: 'b', needs: ['c'] },
    { id: 'c', needs: ['a'] },
  ]), (error: Error & { code?: string }) => error.code === 'CYCLIC_DEPENDENCY' && /a -> b -> c -> a/.test(error.message), 'the cycle names every participant')
  checkpoint.deepEqual(order([
    { id: 'local', needs: ['remote', 'missing'] },
  ]), ['local'], 'dependencies outside the candidate set stay with call-time policy')
})
