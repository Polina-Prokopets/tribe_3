import ServerCard from './ServerCard.jsx'
import NodesTable from './NodesTable.jsx'
import { countByStatus } from '../state.js'

// Вкладка «Обзор»: сводные цифры жив/мёртв, карточки серверов и таблица
// контейнеров. Данные приходят пропсом — загрузкой занимается только App.
export default function Overview({ data }) {
  const hostCounts = countByStatus(data.hosts)
  const nodeCounts = countByStatus(data.nodes)

  return (
    <>
      <div className="summary">
        <div className="stat">
          <div className="stat-value">{data.hosts.length}</div>
          <div className="stat-label">Серверов</div>
        </div>
        <div className="stat good">
          <div className="stat-value">{hostCounts.active}</div>
          <div className="stat-label">Активны</div>
        </div>
        <div className="stat bad">
          <div className="stat-value">{hostCounts.dead}</div>
          <div className="stat-label">Упали</div>
        </div>
        <div className="stat">
          <div className="stat-value">{data.nodes.length}</div>
          <div className="stat-label">Контейнеров</div>
        </div>
        <div className="stat bad">
          <div className="stat-value">{nodeCounts.dead}</div>
          <div className="stat-label">Мёртвых узлов</div>
        </div>
      </div>

      <div className="section-title">Серверы</div>
      <div className="cards">
        {data.hosts.map((host) => <ServerCard key={host.id} host={host} />)}
      </div>

      <div className="section-title">Контейнеры</div>
      <NodesTable nodes={data.nodes} />
    </>
  )
}
