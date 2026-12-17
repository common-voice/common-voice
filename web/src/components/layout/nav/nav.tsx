import * as React from 'react'

import { menuItems } from './menu-items'
import ContributeMenu from './contribute-menu'
import { useAccount } from '../../../hooks/store-hooks'
import { useOutsideClick } from '../../../hooks/use-outside-click'
import { typedObjectKeys } from '../../../utility'

import './nav.css'

type NavProps = {
  id?: string
  shouldExpandNavItems?: boolean
  isContributionPageActive?: boolean
  children?: React.ReactNode
  toggleMenu?: () => void
}

export type NavItem = 'speak' | 'listen' | 'write' | 'about' | 'download'

const Nav: React.FC<NavProps> = ({
  children,
  shouldExpandNavItems,
  isContributionPageActive,
  toggleMenu,
  ...props
}) => {
  const [activeNavItem, setActiveNavItem] = React.useState<NavItem | null>(null)

  const account = useAccount()

  const handleNavItemClick = React.useCallback((navItem: NavItem) => {
    setActiveNavItem(prev => (prev === navItem ? null : navItem))
  }, [])

  const handleClickOutside = () => {
    setActiveNavItem(null)
  }

  const ref = useOutsideClick(handleClickOutside)

  const renderMenu = (menuItem: NavItem) => {
    const menu = (
      <ContributeMenu
        key={menuItem}
        showMenu={activeNavItem === menuItem}
        setShowMenu={handleNavItemClick}
        showMobileMenu={activeNavItem === menuItem}
        isUserLoggedIn={Boolean(account)}
        menuItems={menuItems[menuItem].items}
        menuLabel={menuItem}
        menuTooltip={menuItems[menuItem].menuTooltip}
        menuAriaLabel={menuItems[menuItem].menuAriaLabel}
        toggleMenu={toggleMenu}
      />
    )

    return menu
  }

  return (
    <nav {...props} className="nav-list" aria-label="Main Navigation" ref={ref}>
      <div className="nav-links">
        <div className={shouldExpandNavItems ? 'fade-in' : 'fade-out'}>
          {typedObjectKeys(menuItems).map(key => {
            return (
              <React.Fragment key={key}>
                {renderMenu(key)}
                <div className="divider" />
              </React.Fragment>
            )
          })}
        </div>
      </div>
      {children}
    </nav>
  )
}

export default Nav
