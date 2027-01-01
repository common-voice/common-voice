import { Localized } from '@fluent/react'
import * as React from 'react'
import { useEffect, useRef } from 'react'
import { useAccount, useAPI } from '../../../../hooks/store-hooks'
import URLS from '../../../../urls'
import { MicIcon, PlayOutlineIcon } from '../../../ui/icons'
import { LinkButton } from '../../../ui/ui'
import Props from '../props'

import './awards.css'

const NoAwardsPage = ({ dashboardLocale }: { dashboardLocale: string }) => (
  <div className="no-awards-page">
    <img src={require('./stars.svg')} alt="Stars" />
    <Localized id="no-awards-title">
      <h1>Earn your first award, create a goal</h1>
    </Localized>
    <LinkButton
      rounded
      to={
        URLS.DASHBOARD +
        (dashboardLocale ? '/' + dashboardLocale : '') +
        URLS.GOALS
      }>
      <Localized id="get-started-goals">
        <span>Get started with goals</span>
      </Localized>
    </LinkButton>
    <Localized id="no-awards-description">
      <p>When you complete a personal goal, your awards will show up here.</p>
    </Localized>
  </div>
)

const INTERVAL_LABELS: { [key: number]: string } = {
  1: 'goal-interval-daily',
  7: 'goal-interval-weekly',
}

const IntervalText = ({ interval }: { interval: number }) => {
  const id = INTERVAL_LABELS[interval]
  if (!id) {
    return <>{interval}</>
  }
  return (
    <Localized id={id}>
      <span>{interval}</span>
    </Localized>
  )
}

const Wave = () => (
  <svg className="wave" width="172" height="70" viewBox="0 0 172 70">
    <defs>
      <linearGradient id="wave-b" x1="50%" x2="50%" y1="100%" y2="0%">
        <stop offset="0%" stopColor="#040101" stopOpacity="0" />
        <stop offset="100%" stopColor="#000" stopOpacity="0.3" />
      </linearGradient>
      <path
        id="wave-a"
        d="M0 49.237c22.655-18.809 30.755-2.594 58.986-2.594C89.25 46.643 100.896 10 128 10c21 0 26 9 44 16.117V80H0V49.237z"
      />
    </defs>
    <use
      fill="url(#wave-b)"
      fillRule="evenodd"
      opacity=".5"
      transform="matrix(-1 0 0 1 172 -10)"
      xlinkHref="#wave-a"
    />
  </svg>
)

const AwardBox = ({ award }: any) => (
  <li className={'award-box ' + award.type}>
    <Wave />
    <img className="star" src={require('./star.svg')} alt="Star" />
    <div className="interval">
      <IntervalText interval={award.days_interval} />
    </div>
    <div className="line" />
    <Localized id="award-clips-count" vars={{ count: award.amount }}>
      <div className="amount">{award.amount} Clips</div>
    </Localized>
    <Localized id={award.type}>
      <div className="type">
        {award.type[0].toUpperCase() + award.type.slice(1)}
      </div>
    </Localized>
    <div className="icon">
      {({ speak: <MicIcon />, listen: <PlayOutlineIcon /> } as any)[award.type]}
    </div>
  </li>
)

export default function AwardsPage({ dashboardLocale }: Props) {
  const account = useAccount()
  const api = useAPI()
  const hasSeenAwards = useRef(false)

  useEffect(() => {
    if (!hasSeenAwards.current) {
      hasSeenAwards.current = true
      api.seenAwards().catch(err => {
        console.error('Failed to mark awards as seen:', err)
      })
    }
  }, [])

  if (!account) {
    return null
  }

  const awards = account.awards.filter(
    a => !dashboardLocale || a.locale == dashboardLocale
  )

  if (awards.length == 0) {
    return <NoAwardsPage {...{ dashboardLocale }} />
  }

  const buckets = awards.reduce((buckets, award) => {
    const bucket = buckets[award.days_interval]
    buckets[award.days_interval] = bucket ? [...bucket, award] : [award]
    return buckets
  }, [])

  return (
    <div className="award-lists">
      {buckets.map((bucket: any[], i: number) =>
        bucket ? (
          <React.Fragment key={i}>
            <h2>
              <IntervalText interval={i} />
            </h2>
            <ul>
              {bucket.map((award, i) => (
                <AwardBox key={i} award={award} />
              ))}
            </ul>
          </React.Fragment>
        ) : null
      )}
    </div>
  )
}
