/* eslint-disable jsx-a11y/anchor-has-content */
import * as React from 'react'
import { useState } from 'react'
import { TextButton } from '../ui/ui'
import URLS from '../../urls'
import ContactModal from '../contact-modal/contact-modal'
import { useLocalizedDiscourseURL } from '../locale-helpers'

interface SharedLinkProps {
  id?: string
  children?: React.ReactNode
  className?: string
  dispatch?: any
  style?: any
}

export const GitHubLink = ({ dispatch, ...props }: SharedLinkProps) => {
  return (
    <a
      target="_blank"
      href={`${URLS.GITHUB_ROOT}`}
      rel="noopener noreferrer"
      {...props}
    />
  )
}

export const DeltaReadMoreLink = ({
  dispatch,
  style,
  className,
  ...props
}: SharedLinkProps) => {
  return (
    <a
      className={className}
      style={style}
      target="_blank"
      href={`${URLS.MOZILLA_BLOG_ROOT}/iterating-dataset-access-on-common-voice`}
      rel="noopener noreferrer"
      {...props}
    />
  )
}

export const DiscourseLink = ({ dispatch, ...props }: SharedLinkProps) => {
  const discourseURL = useLocalizedDiscourseURL()
  return <a target="blank" href={discourseURL} {...props} />
}

export const MatrixLink = ({ dispatch, ...props }: SharedLinkProps) => {
  return (
    <a
      target="blank"
      href="https://chat.mozilla.org/#/room/#common-voice:mozilla.org"
      {...props}
    />
  )
}

export const MatrixToLink = ({ dispatch, ...props }: SharedLinkProps) => {
  return (
    <a
      target="blank"
      href="https://matrix.to/#/#common-voice:mozilla.org"
      {...props}
    />
  )
}

export const ContactLink = ({ dispatch, ...props }: SharedLinkProps) => {
  const [showContactModal, setShowContactModal] = useState(false)

  return (
    <>
      {showContactModal && (
        <ContactModal onRequestClose={() => setShowContactModal(false)} />
      )}

      <TextButton {...props} onClick={() => setShowContactModal(true)} />
    </>
  )
}

export const MdcLink = ({ dispatch, ...props }: SharedLinkProps) => {
  return (
    <a
      target="_blank"
      href={URLS.MDC_ROOT}
      rel="noopener noreferrer"
      {...props}
    />
  )
}

export const CvDatasheetsLink = ({ dispatch, ...props }: SharedLinkProps) => {
  return (
    <a
      target="_blank"
      href={URLS.CV_DATASHEETS}
      rel="noopener noreferrer"
      {...props}
    />
  )
}

export const EmailLink = ({ ...props }: SharedLinkProps) => {
  return (
    <a
      href="mailto:commonvoice@mozilla.com"
      target="_blank"
      rel="noreferrer"
      {...props}
    />
  )
}
